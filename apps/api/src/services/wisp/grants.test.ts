import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { auditLogs, wispGrantRevisions, wispGrants } from '../../db/schema';

/**
 * Guard / shape tests for services/wisp/grants.ts. DB behaviour (RLS, the
 * update trigger, the one-live-per-scope index) is proven against real
 * Postgres in wispGrantsRls.integration.test.ts.
 *
 * `db` is a chain fake: every builder method records itself and returns the
 * chain; awaiting the chain resolves the next queued result (an Error rejects).
 */
const h = vi.hoisted(() => {
  const results: unknown[] = [];
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const next = () => (results.length ? results.shift() : []);
  /**
   * The audit row insert, and the revision-key check and scope election
   * before it (changeGrantWithAudit), resolve to nothing without consuming a
   * queued result, so the queues stay the grant's own reads and writes.
   */
  const bookkeeping = (op: string, args: unknown[]): boolean => {
    const first = args[0] as Record<string | symbol, unknown> | undefined;
    if (op === 'insert') return first?.[Symbol.for('drizzle:Name')] === 'audit_logs';
    if (op === 'execute') {
      const chunks = (first?.queryChunks ?? []) as Array<{ value?: unknown }>;
      const text = chunks.map((c) => (Array.isArray(c.value) ? c.value.join('') : '')).join('');
      return text.includes("set_config('breeze.scope'") || text.startsWith('SET CONSTRAINTS ');
    }
    return false;
  };
  const chain = (consume = true): unknown => {
    const proxy: unknown = new Proxy(function noop() {}, {
      get(_t, prop) {
        if (prop === 'then') {
          const value = consume ? next() : [];
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            (value instanceof Error ? Promise.reject(value) : Promise.resolve(value)).then(res, rej);
        }
        return (...args: unknown[]) => {
          calls.push({ op: String(prop), args });
          return proxy;
        };
      },
    });
    return proxy;
  };
  const db: Record<string, unknown> = {};
  for (const op of ['select', 'insert', 'update', 'delete', 'execute']) {
    db[op] = (...args: unknown[]) => {
      calls.push({ op, args });
      return chain(!bookkeeping(op, args));
    };
  }
  db.transaction = async (fn: (tx: unknown) => unknown) => fn(db);
  return {
    results,
    calls,
    db,
    consumeStepUpGrant: vi.fn(),
    getUserEpochs: vi.fn(),
    computeLiveHumanTerm: vi.fn(),
    createAuditLogAsync: vi.fn(),
    markRequestAuditWritten: vi.fn(),
    loadWispEntitlement: vi.fn(),
    getEntitlements: vi.fn(),
    hasSatisfiedMfa: vi.fn(),
    /** routes/auth/schemas ENABLE_2FA, read through a getter so a test can turn it off. */
    enable2fa: { value: true },
    getPartnerSettings: vi.fn(),
  };
});

vi.mock('../../db', () => ({
  db: h.db,
  runOutsideDbContext: vi.fn((fn: () => unknown) => {
    h.calls.push({ op: 'outside', args: [] });
    return fn();
  }),
  // The caller's request context (a grant change reopens it outside the request).
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'partner' })),
  withDbAccessContext: vi.fn(async (_context: unknown, fn: () => Promise<unknown>) => {
    h.calls.push({ op: 'tx:begin', args: [] });
    const value = await fn();
    h.calls.push({ op: 'tx:commit', args: [] });
    return value;
  }),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../mfaStepUpGrant', async (orig) => ({
  ...(await orig<typeof import('../mfaStepUpGrant')>()),
  consumeStepUpGrant: h.consumeStepUpGrant,
}));
vi.mock('../authEpochs', () => ({ getUserEpochs: h.getUserEpochs }));
vi.mock('../auditService', () => ({ createAuditLogAsync: h.createAuditLogAsync, markRequestAuditWritten: h.markRequestAuditWritten }));
vi.mock('./wispEntitlementLimits', () => ({ loadWispEntitlement: h.loadWispEntitlement }));
// W05 plan budget default (spec §16): createGrant reads the partner's plan.
vi.mock('../entitlements', async (orig) => ({
  ...(await orig<typeof import('../entitlements')>()),
  getEntitlements: h.getEntitlements,
}));
vi.mock('../../middleware/auth', () => ({ hasSatisfiedMfa: h.hasSatisfiedMfa }));
vi.mock('../../routes/auth/schemas', async (orig) => ({
  ...(await orig<typeof import('../../routes/auth/schemas')>()),
  get ENABLE_2FA() {
    return h.enable2fa.value;
  },
}));
// W08 (w00 A35): the partner enable switch. Mocked so the chain fake's result
// queue is not shifted by the switch read.
vi.mock('./partnerSettings', () => ({ getPartnerSettings: h.getPartnerSettings }));
vi.mock('./grantAuthority', async (orig) => ({
  ...(await orig<typeof import('./grantAuthority')>()),
  computeLiveHumanTerm: h.computeLiveHumanTerm,
}));

import {
  createGrant,
  refreshGrant,
  revokeGrant,
  pauseGrant,
  resumeGrant,
  userPauseGrant,
  userResumeGrant,
  updateGrantSettings,
  wideningAvailable,
  resolveMaxGrants,
  listGrants,
  getActiveGrantForUser,
  previewGrantCeiling,
  assessmentAutonomySelectable,
  assessmentAutonomySelectableForReach,
  WispGrantError,
  GrantLimitReachedError,
} from './grants';
import { ceilingSnapshotHash } from './grantAuthority';
import { EntitlementResolutionError } from '../entitlements';
import { wispGrantResourceDigest } from '../mfaStepUpGrant';
import type { AuthContext } from '../../middleware/auth';

const PARTNER = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const ADMIN = '44444444-4444-4444-8444-444444444444';

function auth(o: Partial<AuthContext> = {}): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: USER, email: 'tech@example.test', name: 'Tech', isPlatformAdmin: false },
    token: { sid: 'sid-1', mfa: true } as never,
    partnerId: PARTNER,
    orgId: null,
    scope: 'partner',
    accessibleOrgIds: [ORG],
    partnerOrgAccess: 'selected',
    orgCondition: () => undefined,
    canAccessOrg: (id: string) => id === ORG,
    ...o,
  } as AuthContext;
}

const LIVE = { ok: true as const, permissionKeys: ['ai_sessions:use', 'devices:read'], orgIds: [ORG], siteIds: null, partnerOrgAccess: 'selected' as const };

const grantRow = (o: Record<string, unknown> = {}) => ({
  id: 'g1', partnerId: PARTNER, orgId: null, grantorUserId: USER, grantee: 'wisp', currentRevisionId: 'r1',
  status: 'active', pausedReason: null, pausedAt: null, revokedAt: null, revokedByUserId: null,
  expiresAt: new Date(Date.now() + 30 * 86_400_000), budgetCentsPerDay: 200, floorTickMinutes: 30,
  assessmentAutonomy: 'ask', createdAt: new Date(), updatedAt: new Date(), ...o,
});

const callsOf = (op: string) => h.calls.filter((c) => c.op === op);
const valuesInserted = () => callsOf('values').map((c) => c.args[0] as Record<string, unknown>);
const setsApplied = () => callsOf('set').map((c) => c.args[0] as Record<string, unknown>);
/** The grant audit rows inserted on a change's own transaction (changeGrantWithAudit). */
const audited = () => valuesInserted().filter((v) => v.resourceType === 'wisp_grant');

beforeEach(() => {
  h.results.length = 0;
  h.calls.length = 0;
  vi.clearAllMocks();
  h.hasSatisfiedMfa.mockReturnValue(true);
  h.getUserEpochs.mockResolvedValue({ authEpoch: 3, mfaEpoch: 4 });
  h.consumeStepUpGrant.mockResolvedValue(true);
  h.computeLiveHumanTerm.mockResolvedValue(LIVE);
  h.loadWispEntitlement.mockResolvedValue({ enabled: true, limits: null });
  h.getEntitlements.mockResolvedValue({ plan: 'pro', entitlements: { wisp: { state: 'enabled', limits: null } } });
  h.getPartnerSettings.mockResolvedValue({ enabled: true, urgentCapableSeverities: [] });
  h.enable2fa.value = true;
  vi.unstubAllEnvs();
});

describe('createGrant', () => {
  const scope = { partnerId: PARTNER, orgId: null };

  it('refuses a non-user_session principal with not_user_session before touching step-up', async () => {
    await expect(createGrant({ auth: auth({ principal: { kind: 'api_key' } } as never), scope, stepUpGrantId: 's' }))
      .rejects.toMatchObject({ code: 'not_user_session' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
  });

  it('refuses auth.partnerId !== scope.partnerId with partner_mismatch', async () => {
    await expect(createGrant({ auth: auth({ partnerId: 'other' }), scope, stepUpGrantId: 's' }))
      .rejects.toMatchObject({ code: 'partner_mismatch' });
  });

  it('refuses an organization-scoped caller with partner_mismatch', async () => {
    await expect(createGrant({ auth: auth({ scope: 'organization' }), scope, stepUpGrantId: 's' }))
      .rejects.toMatchObject({ code: 'partner_mismatch' });
  });

  it('refuses an orgId the caller cannot reach (auth.canAccessOrg false) with org_out_of_reach', async () => {
    await expect(createGrant({ auth: auth(), scope: { partnerId: PARTNER, orgId: 'not-mine' }, stepUpGrantId: 's' }))
      .rejects.toMatchObject({ code: 'org_out_of_reach' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
  });

  it('refuses when hasSatisfiedMfa(auth) is false with mfa_required', async () => {
    h.hasSatisfiedMfa.mockReturnValue(false);
    await expect(createGrant({ auth: auth(), scope, stepUpGrantId: 's' })).rejects.toMatchObject({ code: 'mfa_required' });
  });

  it('maps a failed live term to its reason before consuming the step-up', async () => {
    h.computeLiveHumanTerm.mockResolvedValue({ ok: false, reason: 'grantor_access_lost' });
    await expect(createGrant({ auth: auth(), scope, stepUpGrantId: 's' })).rejects.toMatchObject({ code: 'grantor_access_lost' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
  });

  it('binds the consumed step-up to the grantor, scope and live ceiling hash; a false consume is step_up_required', async () => {
    h.consumeStepUpGrant.mockResolvedValue(false);
    await expect(createGrant({ auth: auth(), scope: { partnerId: PARTNER, orgId: ORG }, stepUpGrantId: 'step-1' }))
      .rejects.toMatchObject({ code: 'step_up_required' });
    const [id, bind] = h.consumeStepUpGrant.mock.calls[0]!;
    expect(id).toBe('step-1');
    expect(bind).toMatchObject({ userId: USER, operation: 'wisp_grant', authEpoch: 3, mfaEpoch: 4, sid: 'sid-1' });
    expect(bind.resourceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(valuesInserted()).toEqual([]);
  });

  it('the digest it consumes is exactly the one the preview hash yields', async () => {
    const preview = await previewGrantCeiling({ auth: auth(), scope: { partnerId: PARTNER, orgId: ORG } });
    expect(preview.ceilingHash).toBe(ceilingSnapshotHash(preview.ceilingSnapshot));
    h.consumeStepUpGrant.mockResolvedValue(false);
    await expect(createGrant({ auth: auth(), scope: { partnerId: PARTNER, orgId: ORG }, stepUpGrantId: 'step-1' })).rejects.toThrow();
    const [, bind] = h.consumeStepUpGrant.mock.calls[0]!;
    expect(bind.resourceDigest).toBe(wispGrantResourceDigest({ grantorUserId: USER, partnerId: PARTNER, orgId: ORG, requestedCeilingHash: preview.ceilingHash }));
  });

  it('pins partnerWide only for a partner-wide scope held with org_access all', async () => {
    h.computeLiveHumanTerm.mockResolvedValue({ ...LIVE, partnerOrgAccess: 'all' });
    const wide = await previewGrantCeiling({ auth: auth(), scope: { partnerId: PARTNER, orgId: null } });
    expect(wide.ceilingSnapshot.partnerWide).toBe(true);
    const scoped = await previewGrantCeiling({ auth: auth(), scope: { partnerId: PARTNER, orgId: ORG } });
    expect(scoped.ceilingSnapshot.partnerWide).toBe(false);
    h.computeLiveHumanTerm.mockResolvedValue(LIVE); // selected
    const selected = await previewGrantCeiling({ auth: auth(), scope: { partnerId: PARTNER, orgId: null } });
    expect(selected.ceilingSnapshot.partnerWide).toBe(false);
  });

  it('writes grant + revision 1 + current pointer; factor_proof is { method, verifiedAt } only; defaults', async () => {
    h.results.push([grantRow({ currentRevisionId: null })]); // insert grant returning
    h.results.push([{ id: 'r1' }]); // insert revision returning
    h.results.push([grantRow()]); // update current_revision_id returning
    const before = Date.now();
    const grant = await createGrant({ auth: auth(), scope, stepUpGrantId: 'step-1' });

    expect(grant).toMatchObject({ id: 'g1', currentRevisionId: 'r1', grantee: 'wisp', budgetCentsPerDay: 200, floorTickMinutes: 30 });
    const [grantValues, revisionValues] = valuesInserted();
    expect(callsOf('insert').map((c) => c.args[0])).toEqual([wispGrants, wispGrantRevisions]);
    expect(grantValues).toMatchObject({ partnerId: PARTNER, orgId: null, grantorUserId: USER, grantee: 'wisp', budgetCentsPerDay: 200, floorTickMinutes: 30 });
    const expiresAt = grantValues!.expiresAt as Date;
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 90 * 86_400_000 - 1000);
    expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 90 * 86_400_000 + 1000);
    expect(revisionValues).toMatchObject({ grantId: 'g1', partnerId: PARTNER, revision: 1 });
    expect(Object.keys(revisionValues!.factorProof as object).sort()).toEqual(['method', 'verifiedAt']);
    expect(JSON.stringify(revisionValues)).not.toContain('step-1');
    expect(setsApplied()).toContainEqual({ currentRevisionId: 'r1' });
    expect(h.createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({ action: 'wisp.grant.created', resourceType: 'wisp_grant', resourceId: 'g1' }));
  });

  it.each([
    ['pro', 200],
    ['enterprise', 500],
    ['unlimited', 1000],
  ])('stores the plan budget default (spec §16): %s → budgetCentsPerDay %i', async (plan, cents) => {
    h.getEntitlements.mockResolvedValue({ plan, entitlements: { wisp: { state: 'enabled', limits: null } } });
    h.results.push([grantRow({ currentRevisionId: null, budgetCentsPerDay: cents })], [{ id: 'r1' }], [grantRow({ budgetCentsPerDay: cents })]);
    const grant = await createGrant({ auth: auth(), scope, stepUpGrantId: 'step-1' });
    expect(h.getEntitlements).toHaveBeenCalledWith(PARTNER);
    expect(valuesInserted()[0]).toMatchObject({ budgetCentsPerDay: cents });
    expect(grant.budgetCentsPerDay).toBe(cents);
  });

  it('an unresolvable plan read is entitlement_check_failed before the step-up is consumed', async () => {
    h.getEntitlements.mockRejectedValue(new EntitlementResolutionError(PARTNER, new Error('db down')));
    const err = await createGrant({ auth: auth(), scope, stepUpGrantId: 's' }).catch((e) => e);
    expect(err).toMatchObject({ name: 'WispGrantError', code: 'entitlement_check_failed' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(callsOf('insert')).toEqual([]);
  });

  it('maps the one-live-per-scope unique violation to already_active', async () => {
    h.results.push(Object.assign(new Error('dup'), { code: '23505', constraint_name: 'wisp_grants_one_live_per_scope_uq' }));
    await expect(createGrant({ auth: auth(), scope, stepUpGrantId: 'step-1' })).rejects.toMatchObject({ code: 'already_active' });
  });

  it('throws GrantLimitReachedError when active grants ≥ maxGrants, before consuming the step-up and before any insert', async () => {
    h.loadWispEntitlement.mockResolvedValue({ enabled: true, limits: { maxGrants: 2, budgetCentsPerDayCeiling: 1000, minFloorTickMinutes: 15 } });
    h.results.push([{ count: 2 }]);
    const err = await createGrant({ auth: auth(), scope, stepUpGrantId: 's' }).catch((e) => e);
    expect(err).toBeInstanceOf(GrantLimitReachedError);
    expect(err).toMatchObject({ code: 'grant_limit_reached', maxGrants: 2, active: 2, partnerId: PARTNER });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(callsOf('insert')).toEqual([]);
  });

  // Which statuses count is proven against real rows in wispGrantsRls.integration.test.ts.
  it('admits when active count < maxGrants (count 1 of 2)', async () => {
    h.loadWispEntitlement.mockResolvedValue({ enabled: true, limits: { maxGrants: 2, budgetCentsPerDayCeiling: 1000, minFloorTickMinutes: 15 } });
    h.results.push([{ count: 1 }], [grantRow({ currentRevisionId: null })], [{ id: 'r1' }], [grantRow()]);
    await expect(createGrant({ auth: auth(), scope, stepUpGrantId: 's' })).resolves.toMatchObject({ id: 'g1' });
  });

  it('applies no cap when the entitlement is enabled with no limits (A21)', async () => {
    h.loadWispEntitlement.mockResolvedValue({ enabled: true, limits: null });
    h.results.push([grantRow({ currentRevisionId: null })], [{ id: 'r1' }], [grantRow()]);
    await expect(createGrant({ auth: auth(), scope, stepUpGrantId: 's' })).resolves.toMatchObject({ id: 'g1' });
    // No count(*) was issued: had one run, it would have consumed the grant row queued for the insert.
  });

  it('fails closed when the wisp entitlement is disabled: entitlement_required, step-up not consumed, nothing inserted', async () => {
    h.loadWispEntitlement.mockResolvedValue({ enabled: false });
    const err = await createGrant({ auth: auth(), scope, stepUpGrantId: 's' }).catch((e) => e);
    expect(err).toBeInstanceOf(WispGrantError);
    expect(err).toMatchObject({ code: 'entitlement_required' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(callsOf('insert')).toEqual([]);
  });

  it('fails closed when entitlements cannot be resolved: entitlement_check_failed, step-up not consumed, nothing inserted', async () => {
    h.loadWispEntitlement.mockRejectedValue(new EntitlementResolutionError(PARTNER, new Error('db down')));
    const err = await createGrant({ auth: auth(), scope, stepUpGrantId: 's' }).catch((e) => e);
    expect(err).toBeInstanceOf(WispGrantError);
    expect(err).toMatchObject({ code: 'entitlement_check_failed' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(callsOf('insert')).toEqual([]);
  });
});

describe('resolveMaxGrants', () => {
  it('enabled → limits.maxGrants; enabled with no limits → null (no cap)', async () => {
    h.loadWispEntitlement.mockResolvedValueOnce({ enabled: true, limits: { maxGrants: 25, budgetCentsPerDayCeiling: 1000, minFloorTickMinutes: 15 } });
    expect(await resolveMaxGrants(PARTNER)).toBe(25);
    h.loadWispEntitlement.mockResolvedValueOnce({ enabled: true, limits: { maxGrants: 0, budgetCentsPerDayCeiling: 0, minFloorTickMinutes: 15 } });
    expect(await resolveMaxGrants(PARTNER)).toBe(0);
    h.loadWispEntitlement.mockResolvedValueOnce({ enabled: true, limits: null });
    expect(await resolveMaxGrants(PARTNER)).toBeNull();
  });

  it('disabled → WispGrantError entitlement_required; unresolvable → entitlement_check_failed', async () => {
    h.loadWispEntitlement.mockResolvedValueOnce({ enabled: false });
    await expect(resolveMaxGrants(PARTNER)).rejects.toMatchObject({ name: 'WispGrantError', code: 'entitlement_required' });
    h.loadWispEntitlement.mockRejectedValueOnce(new EntitlementResolutionError(PARTNER, new Error('db down')));
    await expect(resolveMaxGrants(PARTNER)).rejects.toMatchObject({ name: 'WispGrantError', code: 'entitlement_check_failed' });
  });

  it('any other error is a bug and propagates as itself (never read as "no cap")', async () => {
    const bug = new TypeError('fold bug');
    h.loadWispEntitlement.mockRejectedValueOnce(bug);
    await expect(resolveMaxGrants(PARTNER)).rejects.toBe(bug);
  });
});

describe('refreshGrant', () => {
  it('inserts revision n+1, moves the pointer and expiry, and never updates the previous revision row', async () => {
    h.results.push([grantRow()]); // load grant
    h.results.push([{ maxRevision: 3 }]); // max revision
    h.results.push([{ id: 'r4' }]); // insert revision
    h.results.push([grantRow({ currentRevisionId: 'r4' })]); // update grant
    const g = await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' });
    expect(g.currentRevisionId).toBe('r4');
    expect(callsOf('insert').map((c) => c.args[0])).toEqual([wispGrantRevisions, auditLogs]);
    expect(valuesInserted()[0]).toMatchObject({ grantId: 'g1', revision: 4 });
    expect(callsOf('update').map((c) => c.args[0])).toEqual([wispGrants]);
    expect(Object.keys(setsApplied()[0]!).sort()).toEqual(['currentRevisionId', 'expiresAt']);
    expect(setsApplied()[0]).toMatchObject({ currentRevisionId: 'r4', expiresAt: expect.any(Date) });
  });

  it('never consults the entitlement: an existing grant refreshes even after wisp is disabled for the partner', async () => {
    h.loadWispEntitlement.mockResolvedValue({ enabled: false });
    h.results.push([grantRow()], [{ maxRevision: 1 }], [{ id: 'r2' }], [grantRow({ currentRevisionId: 'r2' })]);
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' })).resolves.toMatchObject({ currentRevisionId: 'r2' });
    expect(h.loadWispEntitlement).not.toHaveBeenCalled();
  });

  it('refreshing a PAUSED grant re-pins it but leaves it paused (no status in the update)', async () => {
    h.results.push([grantRow({ status: 'paused', pausedReason: 'user_paused' })], [{ maxRevision: 1 }], [{ id: 'r2' }],
      [grantRow({ status: 'paused', pausedReason: 'user_paused', currentRevisionId: 'r2' })]);
    const g = await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' });
    expect(g).toMatchObject({ status: 'paused', currentRevisionId: 'r2' });
    expect(setsApplied()[0]).not.toHaveProperty('status');
  });

  it('a concurrent refresh that loses the revision race is a 409-class grant_changed, not a 500', async () => {
    h.results.push([grantRow()], [{ maxRevision: 1 }], Object.assign(new Error('dup'), { cause: { code: '23505', constraint_name: 'wisp_grant_revisions_grant_rev_uq' } }));
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' })).rejects.toMatchObject({ code: 'grant_changed' });
  });

  it('refuses a non-grantor with forbidden', async () => {
    h.results.push([grantRow({ grantorUserId: ADMIN })]);
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 's' })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('refuses a revoked grant with not_active', async () => {
    h.results.push([grantRow({ status: 'revoked' })]);
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 's' })).rejects.toMatchObject({ code: 'not_active' });
  });
});

describe('updateGrantSettings', () => {
  it('the grantor may change budget/tick; currentRevisionId is untouched', async () => {
    h.results.push([grantRow()], [grantRow({ floorTickMinutes: 60 })]);
    const g = await updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { floorTickMinutes: 60 } });
    expect(g.floorTickMinutes).toBe(60);
    expect(setsApplied()[0]).toEqual({ floorTickMinutes: 60 });
    expect(audited()).toContainEqual(expect.objectContaining({ action: 'wisp.grant.settings_changed' }));
  });

  describe('#10390 summaryRefine: spend, not authority', () => {
    it('is off on a grant that never set it', async () => {
      h.results.push([grantRow()], [grantRow({ floorTickMinutes: 60 })]);
      await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { floorTickMinutes: 60 } }))
        .resolves.toMatchObject({ summaryRefine: false });
    });

    it.each([true, false])('the grantor sets it to %s with no step-up, and the audit records the change', async (value) => {
      h.results.push([grantRow({ summaryRefine: !value })], [grantRow({ summaryRefine: value })]);
      const g = await updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { summaryRefine: value } });
      expect(g.summaryRefine).toBe(value);
      expect(setsApplied()[0]).toEqual({ summaryRefine: value });
      expect(audited()).toContainEqual(expect.objectContaining({
        action: 'wisp.grant.settings_changed',
        details: expect.objectContaining({
          from: expect.objectContaining({ summaryRefine: !value }),
          to: expect.objectContaining({ summaryRefine: value }),
        }),
      }));
    });

    it('a partner admin may set it, like budget; another tech → forbidden', async () => {
      h.results.push([grantRow({ grantorUserId: ADMIN })], [grantRow({ grantorUserId: ADMIN, summaryRefine: true })]);
      await expect(updateGrantSettings({ auth: auth({ partnerOrgAccess: 'all' }), grantId: 'g1', patch: { summaryRefine: true } }))
        .resolves.toMatchObject({ summaryRefine: true });
      h.results.push([grantRow({ grantorUserId: ADMIN })]);
      await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { summaryRefine: true } }))
        .rejects.toMatchObject({ code: 'forbidden' });
    });
  });

  it('a partner admin (canManagePartnerWidePolicies) may too; another tech → forbidden', async () => {
    h.results.push([grantRow({ grantorUserId: ADMIN })], [grantRow({ grantorUserId: ADMIN, budgetCentsPerDay: 500 })]);
    await expect(updateGrantSettings({ auth: auth({ partnerOrgAccess: 'all' }), grantId: 'g1', patch: { budgetCentsPerDay: 500 } }))
      .resolves.toMatchObject({ budgetCentsPerDay: 500 });
    h.results.push([grantRow({ grantorUserId: ADMIN })]);
    await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { budgetCentsPerDay: 500 } }))
      .rejects.toMatchObject({ code: 'forbidden' });
  });

  it('rejects floorTickMinutes 14 and 241, a budget above the max, and an empty patch (settings_out_of_bounds)', async () => {
    for (const patch of [{ floorTickMinutes: 14 }, { floorTickMinutes: 241 }, { budgetCentsPerDay: 5001 }, { budgetCentsPerDay: -1 }, {}]) {
      await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch })).rejects.toMatchObject({ code: 'settings_out_of_bounds' });
    }
    expect(callsOf('update')).toEqual([]);
  });

  it('caller bounds can never lower the 15-minute tick floor (the DB CHECK)', async () => {
    await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { floorTickMinutes: 10 }, bounds: { budgetCentsPerDayMax: 1000, minFloorTickMinutes: 5 } }))
      .rejects.toMatchObject({ code: 'settings_out_of_bounds' });
  });

  it('honours caller-supplied plan bounds', async () => {
    await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { budgetCentsPerDay: 1500 }, bounds: { budgetCentsPerDayMax: 1000, minFloorTickMinutes: 30 } }))
      .rejects.toMatchObject({ code: 'settings_out_of_bounds' });
    await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { floorTickMinutes: 20 }, bounds: { budgetCentsPerDayMax: 1000, minFloorTickMinutes: 30 } }))
      .rejects.toMatchObject({ code: 'settings_out_of_bounds' });
  });
});

describe('wideningAvailable', () => {
  const snap = (o = {}) => ({ version: 1, permissionKeys: ['ai_sessions:use', 'devices:read'], orgIds: [ORG], siteIds: null, toolAllowlist: null, deniedTools: [], ...o });

  it('true when live orgIds or permissionKeys exceed the current snapshot', async () => {
    h.results.push([{ ...grantRow(), ceilingSnapshot: snap() }]);
    h.computeLiveHumanTerm.mockResolvedValueOnce({ ...LIVE, orgIds: [ORG, 'org-new'] });
    expect(await wideningAvailable('g1')).toBe(true);
    h.results.push([{ ...grantRow(), ceilingSnapshot: snap() }]);
    h.computeLiveHumanTerm.mockResolvedValueOnce({ ...LIVE, permissionKeys: [...LIVE.permissionKeys, 'scripts:execute'] });
    expect(await wideningAvailable('g1')).toBe(true);
  });

  it('false when equal, narrower, or the live term is ok:false', async () => {
    h.results.push([{ ...grantRow(), ceilingSnapshot: snap() }]);
    expect(await wideningAvailable('g1')).toBe(false);
    h.results.push([{ ...grantRow(), ceilingSnapshot: snap() }]);
    h.computeLiveHumanTerm.mockResolvedValueOnce({ ...LIVE, permissionKeys: ['ai_sessions:use'] });
    expect(await wideningAvailable('g1')).toBe(false);
    h.results.push([{ ...grantRow(), ceilingSnapshot: snap() }]);
    h.computeLiveHumanTerm.mockResolvedValueOnce({ ok: false, reason: 'grantor_suspended' });
    expect(await wideningAvailable('g1')).toBe(false);
  });

  it('a partner-wide grant whose grantor gained org_access all since the pin offers a widening', async () => {
    h.results.push([{ ...grantRow(), ceilingSnapshot: snap({ partnerWide: false }) }]);
    h.computeLiveHumanTerm.mockResolvedValueOnce({ ...LIVE, partnerOrgAccess: 'all' });
    expect(await wideningAvailable('g1')).toBe(true);
    h.results.push([{ ...grantRow(), ceilingSnapshot: snap({ partnerWide: true }) }]);
    h.computeLiveHumanTerm.mockResolvedValueOnce({ ...LIVE, partnerOrgAccess: 'all' });
    expect(await wideningAvailable('g1')).toBe(false);
  });

  it('a new org outside an org-scoped grant is not a widening', async () => {
    h.results.push([{ ...grantRow({ orgId: ORG }), ceilingSnapshot: snap() }]);
    h.computeLiveHumanTerm.mockResolvedValueOnce({ ...LIVE, orgIds: [ORG, 'org-new'] });
    expect(await wideningAvailable('g1')).toBe(false);
  });
});

describe('revokeGrant', () => {
  it('by a non-grantor who is not canManagePartnerWidePolicies → forbidden', async () => {
    h.results.push([grantRow({ grantorUserId: ADMIN })]);
    await expect(revokeGrant({ auth: auth(), grantId: 'g1' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(callsOf('update')).toEqual([]);
  });

  it('by a partner admin succeeds and stamps revoked_by_user_id = admin', async () => {
    h.results.push([grantRow()], [grantRow({ status: 'revoked' })]);
    await revokeGrant({ auth: auth({ user: { id: ADMIN, email: 'a@example.test', name: 'A', isPlatformAdmin: false }, partnerOrgAccess: 'all' }), grantId: 'g1' });
    expect(setsApplied()[0]).toMatchObject({ status: 'revoked', revokedByUserId: ADMIN, pausedReason: null, revokedAt: expect.any(Date) });
    expect(h.createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({ action: 'wisp.grant.revoked', actorId: ADMIN }));
  });

  it('an unknown grant is not_found', async () => {
    h.results.push([]);
    await expect(revokeGrant({ auth: auth(), grantId: 'g1' })).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('pauseGrant / resumeGrant (system paths)', () => {
  it('pauseGrant is a no-op on a revoked grant (never resurrects a terminal row)', async () => {
    h.results.push([grantRow({ status: 'revoked' })]);
    await pauseGrant('g1', 'grantor_access_lost');
    expect(callsOf('update')).toEqual([]);
  });

  it('pauseGrant moves active → paused with the reason', async () => {
    h.results.push([grantRow()], [grantRow({ status: 'paused', pausedReason: 'grantor_suspended' })]);
    await pauseGrant('g1', 'grantor_suspended');
    expect(setsApplied()[0]).toMatchObject({ status: 'paused', pausedReason: 'grantor_suspended', pausedAt: expect.any(Date) });
  });

  it('a system reason overwrites user_paused; a later system reason never overwrites an earlier one', async () => {
    h.results.push([grantRow({ status: 'paused', pausedReason: 'user_paused' })], [grantRow()]);
    await pauseGrant('g1', 'grantor_access_lost');
    expect(setsApplied()[0]).toMatchObject({ pausedReason: 'grantor_access_lost' });
    h.calls.length = 0;
    h.results.push([grantRow({ status: 'paused', pausedReason: 'budget_exhausted' })]);
    await pauseGrant('g1', 'grantor_access_lost');
    expect(callsOf('update')).toEqual([]);
  });

  it('pauseGrant({ onlyFromActive }) leaves an already-paused grant (incl. user_paused) untouched', async () => {
    h.results.push([grantRow({ status: 'paused', pausedReason: 'user_paused' })]);
    await pauseGrant('g1', 'grantor_access_lost', { onlyFromActive: true });
    expect(callsOf('update')).toEqual([]);
  });

  it('resumeGrant(id, expectedReason) resumes only the pause the caller judged', async () => {
    h.results.push([grantRow({ status: 'paused', pausedReason: 'budget_exhausted' })]);
    await resumeGrant('g1', 'grantor_access_lost');
    expect(callsOf('update')).toEqual([]);
    h.results.push([grantRow({ status: 'paused', pausedReason: 'grantor_access_lost' })], [grantRow()]);
    await resumeGrant('g1', 'grantor_access_lost');
    expect(setsApplied()[0]).toMatchObject({ status: 'active' });
  });

  it('resumeGrant only moves paused → active, and never a user_paused grant', async () => {
    h.results.push([grantRow()]);
    await resumeGrant('g1');
    expect(callsOf('update')).toEqual([]);
    h.results.push([grantRow({ status: 'paused', pausedReason: 'user_paused' })]);
    await resumeGrant('g1');
    expect(callsOf('update')).toEqual([]);
    h.results.push([grantRow({ status: 'paused', pausedReason: 'grantor_access_lost' })], [grantRow()]);
    await resumeGrant('g1');
    expect(setsApplied()[0]).toMatchObject({ status: 'active', pausedReason: null, pausedAt: null });
  });
});

describe('userPauseGrant / userResumeGrant (w00 A29)', () => {
  it('userPauseGrant by a non-grantor → forbidden', async () => {
    h.results.push([grantRow({ grantorUserId: ADMIN })]);
    await expect(userPauseGrant({ auth: auth(), grantId: 'g1' })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('userPauseGrant: active → paused/user_paused', async () => {
    h.results.push([grantRow()], [grantRow({ status: 'paused', pausedReason: 'user_paused' })]);
    const g = await userPauseGrant({ auth: auth(), grantId: 'g1' });
    expect(g).toMatchObject({ status: 'paused', pausedReason: 'user_paused' });
    expect(setsApplied()[0]).toMatchObject({ status: 'paused', pausedReason: 'user_paused' });
    expect(h.createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({ action: 'wisp.grant.paused', details: expect.objectContaining({ reason: 'user_paused' }) }));
  });

  it('userResumeGrant on paused_reason entitlement_lost → not_user_paused', async () => {
    h.results.push([grantRow({ status: 'paused', pausedReason: 'entitlement_lost' })]);
    await expect(userResumeGrant({ auth: auth(), grantId: 'g1' })).rejects.toMatchObject({ code: 'not_user_paused' });
    expect(callsOf('update')).toEqual([]);
  });

  it('userResumeGrant on user_paused → active with the same currentRevisionId', async () => {
    h.results.push([grantRow({ status: 'paused', pausedReason: 'user_paused' })], [grantRow()], []);
    const g = await userResumeGrant({ auth: auth(), grantId: 'g1' });
    expect(g).toMatchObject({ status: 'active', currentRevisionId: 'r1' });
    expect(setsApplied()[0]).toEqual({ status: 'active', pausedReason: null, pausedAt: null });
  });

  it('userResumeGrant fails closed when the grantor lost standing meanwhile', async () => {
    h.results.push([grantRow({ status: 'paused', pausedReason: 'user_paused' })]);
    h.computeLiveHumanTerm.mockResolvedValueOnce({ ok: false, reason: 'grantor_suspended' });
    await expect(userResumeGrant({ auth: auth(), grantId: 'g1' })).rejects.toMatchObject({ code: 'grantor_suspended' });
  });
});

describe('listGrants', () => {
  it('view=partner requires canManagePartnerWidePolicies', async () => {
    await expect(listGrants({ auth: auth(), view: 'partner' })).rejects.toMatchObject({ code: 'forbidden' });
    h.results.push([grantRow()]);
    await expect(listGrants({ auth: auth({ partnerOrgAccess: 'all' }), view: 'partner' })).resolves.toHaveLength(1);
  });

  it('WispGrantError carries its code', () => {
    expect(new WispGrantError('not_found', 'x').code).toBe('not_found');
  });
});

// --- W07 Task 8: metrics call sites ---
const wm = vi.hoisted(() => ({
  incWispAssessment: vi.fn(), incWispNudge: vi.fn(), incWispConcern: vi.fn(),
  incWispGrantPause: vi.fn(), incWispBudgetExhausted: vi.fn(), setWispGrantsActive: vi.fn(),
}));
vi.mock('../wispMetrics', () => wm);

describe('pauseGrant metrics', () => {
  it('counts wisp_grant_pauses_total{reason} only when a row actually transitioned', async () => {
    wm.incWispGrantPause.mockClear();
    h.results.push([grantRow({ status: 'revoked' })]);
    await pauseGrant('g1', 'grantor_access_lost');
    expect(wm.incWispGrantPause).not.toHaveBeenCalled();
    h.results.push([grantRow()], [grantRow({ status: 'paused', pausedReason: 'grantor_suspended' })]);
    await pauseGrant('g1', 'grantor_suspended');
    expect(wm.incWispGrantPause).toHaveBeenCalledExactlyOnceWith('grantor_suspended');
  });
});

describe('partner enable switch (W08 Task 6, w00 A35)', () => {
  const disabled = () => h.getPartnerSettings.mockResolvedValue({ enabled: false, urgentCapableSeverities: [] });

  it('createGrant refuses partner_disabled before consuming the step-up; nothing inserted', async () => {
    disabled();
    await expect(createGrant({ auth: auth(), scope: { partnerId: PARTNER, orgId: null }, stepUpGrantId: 's' }))
      .rejects.toMatchObject({ code: 'partner_disabled', message: expect.stringMatching(/turned off/) });
    expect(h.getPartnerSettings).toHaveBeenCalledWith(PARTNER);
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(valuesInserted()).toEqual([]);
  });

  it('createGrant admits when the switch is on (the default for a missing row)', async () => {
    h.results.push([grantRow({ currentRevisionId: null })], [{ id: 'r1' }], [grantRow()]);
    await expect(createGrant({ auth: auth(), scope: { partnerId: PARTNER, orgId: null }, stepUpGrantId: 's' })).resolves.toMatchObject({ status: 'active' });
    expect(h.getPartnerSettings).toHaveBeenCalledWith(PARTNER);
  });

  it('userResumeGrant refuses partner_disabled while the switch is off; nothing updated', async () => {
    disabled();
    h.results.push([grantRow({ status: 'paused', pausedReason: 'user_paused' })]);
    await expect(userResumeGrant({ auth: auth(), grantId: 'g1' })).rejects.toMatchObject({ code: 'partner_disabled' });
    expect(callsOf('update')).toEqual([]);
  });

  it('refreshGrant refuses partner_disabled while the switch is off; step-up not consumed, nothing written', async () => {
    disabled();
    h.results.push([grantRow({ status: 'paused', pausedReason: 'partner_disabled' })]);
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 's' })).rejects.toMatchObject({ code: 'partner_disabled' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(valuesInserted()).toEqual([]);
    expect(callsOf('update')).toEqual([]);
  });

  it('partner_disabled is a system pause: userResumeGrant on it is not_user_paused even with the switch back on', async () => {
    h.results.push([grantRow({ status: 'paused', pausedReason: 'partner_disabled' })]);
    await expect(userResumeGrant({ auth: auth(), grantId: 'g1' })).rejects.toMatchObject({ code: 'not_user_paused' });
  });
});

describe('unattended reads (#10973): default off, step-up to enable, grantor-only', () => {
  const SNAPSHOT_FLAG = { unattendedReads: true };
  const scope = { partnerId: PARTNER, orgId: null };

  it('createGrant never turns it on: the column stays default and the snapshot is silent', async () => {
    h.results.push([grantRow()]); // insert grant
    h.results.push([{ id: 'r1' }]); // insert revision
    h.results.push([grantRow()]); // link
    const g = await createGrant({ auth: auth(), scope, stepUpGrantId: 'step-1' });
    expect(g).toMatchObject({ unattendedReads: false, unattendedReadsPinned: false });
    const inserted = valuesInserted();
    expect(inserted[0]).not.toHaveProperty('unattendedReads');
    expect(inserted[1]!.ceilingSnapshot).not.toHaveProperty('unattendedReads');
  });

  it('refresh with the flag: one transaction pins it on revision n+1 and sets the column', async () => {
    h.results.push([grantRow()]); // load grant
    h.results.push([{ maxRevision: 1 }]);
    h.results.push([{ id: 'r2' }]);
    h.results.push([grantRow({ currentRevisionId: 'r2', unattendedReads: true })]);
    const g = await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', unattendedReads: true });
    expect(valuesInserted()[0]!.ceilingSnapshot).toMatchObject(SNAPSHOT_FLAG);
    expect(setsApplied()[0]).toMatchObject({ currentRevisionId: 'r2', unattendedReads: true });
    expect(g).toMatchObject({ unattendedReads: true, unattendedReadsPinned: true });
    expect(audited()).toContainEqual(expect.objectContaining({
      action: 'wisp.grant.refreshed',
      details: expect.objectContaining({ unattendedReads: 'enabled' }),
    }));
  });

  it('the step-up digest binds the flag: a proof minted without it cannot enable it', async () => {
    const noFlag = await previewGrantCeiling({ auth: auth(), scope });
    h.results.push([grantRow()]);
    h.consumeStepUpGrant.mockImplementationOnce(async (_id: string, expected: { resourceDigest: string }) =>
      expected.resourceDigest === wispGrantResourceDigest({ grantorUserId: USER, partnerId: PARTNER, orgId: null, requestedCeilingHash: noFlag.ceilingHash }));
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', unattendedReads: true }))
      .rejects.toMatchObject({ code: 'step_up_required' });
    expect(callsOf('insert')).toHaveLength(0);
    expect(callsOf('update')).toHaveLength(0);
  });

  it('preview with the flag returns the hash the enabling refresh consumes', async () => {
    const preview = await previewGrantCeiling({ auth: auth(), scope, unattendedReads: true });
    expect(preview.ceilingSnapshot).toMatchObject(SNAPSHOT_FLAG);
    h.results.push([grantRow()]);
    h.results.push([{ maxRevision: 1 }]);
    h.results.push([{ id: 'r2' }]);
    h.results.push([grantRow({ currentRevisionId: 'r2', unattendedReads: true })]);
    await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', unattendedReads: true });
    expect(h.consumeStepUpGrant.mock.calls[0]![1]).toMatchObject({
      resourceDigest: wispGrantResourceDigest({ grantorUserId: USER, partnerId: PARTNER, orgId: null, requestedCeilingHash: preview.ceilingHash }),
    });
  });

  it('a plain refresh of a switched-on grant keeps the switch: the new revision stays flagged', async () => {
    h.results.push([grantRow({ unattendedReads: true })]);
    h.results.push([{ maxRevision: 1 }]);
    h.results.push([{ id: 'r2' }]);
    h.results.push([grantRow({ currentRevisionId: 'r2', unattendedReads: true })]);
    const g = await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' });
    expect(valuesInserted()[0]!.ceilingSnapshot).toMatchObject(SNAPSHOT_FLAG);
    expect(setsApplied()[0]).not.toHaveProperty('unattendedReads');
    expect(g.unattendedReads).toBe(true);
  });

  it('a refresh preview naming the grant reports the hash a plain refresh will consume', async () => {
    h.results.push([grantRow({ unattendedReads: true })]);
    const preview = await previewGrantCeiling({ auth: auth(), scope, refreshGrantId: 'g1' });
    expect(preview.ceilingSnapshot).toMatchObject(SNAPSHOT_FLAG);
  });

  it("a refresh preview refuses someone else's grant", async () => {
    h.results.push([grantRow({ grantorUserId: ADMIN })]);
    await expect(previewGrantCeiling({ auth: auth(), scope, refreshGrantId: 'g1' })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('a plain refresh of a switched-off grant stays unflagged', async () => {
    h.results.push([grantRow({ unattendedReads: false })]);
    h.results.push([{ maxRevision: 1 }]);
    h.results.push([{ id: 'r2' }]);
    h.results.push([grantRow({ currentRevisionId: 'r2' })]);
    await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' });
    expect(valuesInserted()[0]!.ceilingSnapshot).not.toHaveProperty('unattendedReads');
  });

  it('the refresh compares the switch: flipped since the row was read, the update misses and asks to retry', async () => {
    h.results.push([grantRow({ unattendedReads: true })]);
    h.results.push([{ maxRevision: 1 }]);
    h.results.push([{ id: 'r2' }]);
    h.results.push([]); // the compare-and-set matched nothing
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' })).rejects.toMatchObject({ code: 'grant_changed' });
    const rendered = callsOf('where').map((c) => new PgDialect().sqlToQuery(c.args[0] as SQL).sql);
    expect(rendered.at(-1)).toMatch(/"unattended_reads" = \$/);
  });

  describe('the named event logs: a second consent, never carried in silently', () => {
    const ALL = { unattendedReads: true, unattendedEventLogs: true };
    const refresh = async (row: Record<string, unknown>, asks: { unattendedReads?: true; unattendedEventLogs?: true }) => {
      h.results.push([grantRow(row)]);
      h.results.push([{ maxRevision: 1 }]);
      h.results.push([{ id: 'r2' }]);
      h.results.push([grantRow({ currentRevisionId: 'r2', unattendedReads: row.unattendedReads === true || asks.unattendedReads === true })]);
      const grant = await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', ...asks });
      return { grant, snapshot: valuesInserted()[0]!.ceilingSnapshot as Record<string, unknown> };
    };

    it('confirming pins both, reports both, and is audited', async () => {
      const { grant, snapshot } = await refresh({ unattendedReads: true, pinnedUnattendedEventLogs: null }, ALL as never);
      expect(snapshot).toMatchObject(ALL);
      expect(grant).toMatchObject(ALL);
      expect(audited()).toContainEqual(expect.objectContaining({
        action: 'wisp.grant.refreshed', details: expect.objectContaining({ unattendedEventLogs: 'enabled' }),
      }));
    });

    it('a page that does not know about it turns on the first consent only', async () => {
      const { grant, snapshot } = await refresh({ unattendedReads: false }, { unattendedReads: true });
      expect(snapshot).toMatchObject({ unattendedReads: true });
      expect(snapshot).not.toHaveProperty('unattendedEventLogs');
      expect(grant).toMatchObject({ unattendedReads: true, unattendedEventLogs: false });
    });

    it('a refresh for another reason keeps what the grant had: confirmed stays, unconfirmed stays off', async () => {
      const kept = await refresh({ unattendedReads: true, pinnedUnattendedEventLogs: 'true' }, {});
      expect(kept.snapshot).toMatchObject(ALL);
      expect(audited().at(-1)!.details).not.toHaveProperty('unattendedEventLogs');
      h.calls.length = 0;
      const off = await refresh({ unattendedReads: true, pinnedUnattendedEventLogs: null }, {});
      expect(off.snapshot).not.toHaveProperty('unattendedEventLogs');
    });

    it('switched off since: turning the first consent back on does not bring the second back', async () => {
      const { snapshot } = await refresh({ unattendedReads: false, pinnedUnattendedEventLogs: 'true' }, { unattendedReads: true });
      expect(snapshot).not.toHaveProperty('unattendedEventLogs');
    });

    it('asked for while the switch is off (another tab turned it off): refused before the proof is spent', async () => {
      h.results.push([grantRow({ unattendedReads: false })]);
      await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', unattendedEventLogs: true }))
        .rejects.toMatchObject({ code: 'grant_changed' });
      expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
      expect(callsOf('insert')).toHaveLength(0);
      h.results.push([grantRow({ unattendedReads: false })]);
      await expect(previewGrantCeiling({ auth: auth(), scope, refreshGrantId: 'g1', unattendedEventLogs: true }))
        .rejects.toMatchObject({ code: 'grant_changed' });
    });

    it('confirmed on its own for a grant whose switch is on', async () => {
      const { grant, snapshot } = await refresh({ unattendedReads: true }, { unattendedEventLogs: true });
      expect(snapshot).toMatchObject(ALL);
      expect(grant).toMatchObject(ALL);
    });

    it('the preview hash is the one the confirming refresh consumes, and differs from the first consent alone', async () => {
      const first = await previewGrantCeiling({ auth: auth(), scope, unattendedReads: true });
      const both = await previewGrantCeiling({ auth: auth(), scope, unattendedReads: true, unattendedEventLogs: true });
      expect(both.ceilingHash).not.toBe(first.ceilingHash);
      await refresh({ unattendedReads: true }, ALL as never);
      expect(h.consumeStepUpGrant.mock.calls[0]![1]).toMatchObject({
        resourceDigest: wispGrantResourceDigest({ grantorUserId: USER, partnerId: PARTNER, orgId: null, requestedCeilingHash: both.ceilingHash }),
      });
    });

    it('a preview of a plain refresh reports the pin that refresh will copy', async () => {
      h.results.push([grantRow({ unattendedReads: true, pinnedUnattendedEventLogs: 'true' })]);
      expect((await previewGrantCeiling({ auth: auth(), scope, refreshGrantId: 'g1' })).ceilingSnapshot).toMatchObject(ALL);
    });

    it('lists it as pinned AND live', async () => {
      h.results.push([
        grantRow({ id: 'a', currentRevisionId: 'r-a', unattendedReads: true }),
        grantRow({ id: 'b', currentRevisionId: 'r-b', unattendedReads: true }),
        grantRow({ id: 'c', currentRevisionId: 'r-c', unattendedReads: false }),
      ]);
      h.results.push([{ id: 'r-a', eventLogs: true }, { id: 'r-b', eventLogs: false }, { id: 'r-c', eventLogs: true }]);
      const grants = await listGrants({ auth: auth(), view: 'mine' });
      expect(grants.map((g) => [g.id, g.unattendedReads, g.unattendedEventLogs])).toEqual([['a', true, true], ['b', true, false], ['c', false, false]]);
    });
  });

  it('getActiveGrantForUser carries both flags, so the main thread entry shows the real switch', async () => {
    h.results.push([grantRow({ unattendedReads: true })]);
    h.results.push([{ id: 'r1' }]);
    await expect(getActiveGrantForUser(USER, scope)).resolves.toMatchObject({ unattendedReads: true, unattendedReadsPinned: true });
    h.results.push([grantRow({ unattendedReads: false })]);
    h.results.push([{ id: 'r1' }]);
    await expect(getActiveGrantForUser(USER, scope)).resolves.toMatchObject({ unattendedReads: false, unattendedReadsPinned: true });
  });

  it('listGrants maps the pin per row: pinned, unpinned, and no revision at all', async () => {
    h.results.push([
      grantRow({ id: 'a', currentRevisionId: 'r-a', unattendedReads: true }),
      grantRow({ id: 'b', currentRevisionId: 'r-b', unattendedReads: false }),
      grantRow({ id: 'c', currentRevisionId: null, unattendedReads: false }),
    ]);
    h.results.push([{ id: 'r-a' }]);
    const grants = await listGrants({ auth: auth(), view: 'mine' });
    expect(grants.map((g) => [g.id, g.unattendedReads, g.unattendedReadsPinned])).toEqual([
      ['a', true, true], ['b', false, false], ['c', false, false],
    ]);
  });

  it('pause and resume report the flags too', async () => {
    h.results.push([grantRow({ unattendedReads: true })]);
    h.results.push([grantRow({ status: 'paused', pausedReason: 'user_paused', unattendedReads: true })]);
    h.results.push([{ id: 'r1' }]);
    await expect(userPauseGrant({ auth: auth(), grantId: 'g1' })).resolves.toMatchObject({ unattendedReads: true, unattendedReadsPinned: true });
  });

  it('settings PATCH: the change and its audit row are one transaction of their own, committed before the response reads anything', async () => {
    h.results.push([grantRow({ unattendedReads: true })]);
    h.results.push([grantRow({ unattendedReads: false })]);
    h.results.push(new Error('connection lost'));
    await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { unattendedReads: false } })).rejects.toThrow('connection lost');
    const ops = h.calls.map((c) => c.op);
    const at = (op: string, from = 0) => ops.indexOf(op, from);
    const begin = at('tx:begin');
    expect(at('outside'), 'opened outside the request transaction').toBeLessThan(begin);
    expect(at('update', begin)).toBeGreaterThan(begin);
    // The revision-key check, the scope election and the audit row come after
    // the change and are the last statements before the commit, the key check
    // first, while still in the caller's scope.
    expect(ops.slice(at('update', begin) + 1, at('tx:commit'))).toEqual(['set', 'where', 'returning', 'execute', 'execute', 'insert', 'values']);
    const statements = h.calls.slice(at('update', begin), at('tx:commit')).filter((c) => c.op === 'execute')
      .map((c) => ((c.args[0] as { queryChunks: Array<{ value?: unknown }> }).queryChunks)
        .map((q) => (Array.isArray(q.value) ? q.value.join('') : '')).join(''));
    expect(statements).toEqual([
      'SET CONSTRAINTS wisp_grants_current_revision_fk IMMEDIATE',
      "select set_config('breeze.scope', 'system', true)",
    ]);
    expect(audited()).toEqual([expect.objectContaining({ action: 'wisp.grant.settings_changed', partnerId: PARTNER, orgId: undefined })]);
    expect(at('select', at('tx:commit')), 'the response read follows the commit').toBeGreaterThan(at('tx:commit'));
    expect(h.createAuditLogAsync).not.toHaveBeenCalled();
  });

  it('non-grantor cannot enable, even a partner admin', async () => {
    h.results.push([grantRow({ grantorUserId: ADMIN })]);
    await expect(refreshGrant({ auth: auth({ partnerOrgAccess: 'all' }), grantId: 'g1', stepUpGrantId: 'step-1', unattendedReads: true }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
  });

  it('settings PATCH refuses true outright (no read, no write)', async () => {
    await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { unattendedReads: true } }))
      .rejects.toMatchObject({ code: 'step_up_required' });
    expect(callsOf('select')).toHaveLength(0);
    expect(callsOf('update')).toHaveLength(0);
  });

  it('settings PATCH false: the grantor turns it off immediately, with an audit trail', async () => {
    h.results.push([grantRow({ unattendedReads: true })]);
    h.results.push([grantRow({ unattendedReads: false })]);
    h.results.push([{ id: 'r1' }]); // the current revision is still flagged
    const g = await updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { unattendedReads: false } });
    expect(setsApplied()[0]).toEqual({ unattendedReads: false });
    expect(g).toMatchObject({ unattendedReads: false, unattendedReadsPinned: true });
    expect(audited()).toContainEqual(expect.objectContaining({
      action: 'wisp.grant.settings_changed',
      details: expect.objectContaining({
        from: expect.objectContaining({ unattendedReads: true }),
        to: expect.objectContaining({ unattendedReads: false }),
      }),
    }));
  });

  it('settings PATCH false: a partner admin may not, though they may change the budget', async () => {
    h.results.push([grantRow({ grantorUserId: ADMIN, unattendedReads: true })]);
    await expect(updateGrantSettings({ auth: auth({ partnerOrgAccess: 'all' }), grantId: 'g1', patch: { unattendedReads: false } }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(callsOf('update')).toHaveLength(0);
  });

  it('effective is pinned AND live: a live column over an unflagged current revision reads off', async () => {
    h.results.push([grantRow({ unattendedReads: true })]);
    h.results.push([]); // revision not flagged
    const [g] = await listGrants({ auth: auth(), view: 'mine' });
    expect(g).toMatchObject({ unattendedReads: false, unattendedReadsPinned: false });
  });
});

describe('assessment autonomy (#12956 W01): the grantor sets the level in settings', () => {
  it.each([
    ['ask', 'record_only'],
    ['record_only', 'ask'],
  ] as const)('the grantor moves it %s → %s with no step-up, and the audit records from/to', async (from, to) => {
    h.results.push([grantRow({ assessmentAutonomy: from })], [grantRow({ assessmentAutonomy: to })]);
    const g = await updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { assessmentAutonomy: to } });
    expect(g.assessmentAutonomy).toBe(to);
    expect(setsApplied()[0]).toEqual({ assessmentAutonomy: to });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(audited()).toContainEqual(expect.objectContaining({
      action: 'wisp.grant.settings_changed',
      details: expect.objectContaining({
        from: expect.objectContaining({ assessmentAutonomy: from }),
        to: expect.objectContaining({ assessmentAutonomy: to }),
      }),
    }));
  });

  it.each(['record_only', 'ask'] as const)('a partner admin who is not the grantor may not set it to %s (pause and revoke are their brakes); nothing written', async (level) => {
    h.results.push([grantRow({ grantorUserId: ADMIN, assessmentAutonomy: level === 'ask' ? 'record_only' : 'ask' })]);
    await expect(updateGrantSettings({ auth: auth({ partnerOrgAccess: 'all' }), grantId: 'g1', patch: { assessmentAutonomy: level } }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(callsOf('update')).toHaveLength(0);
    expect(audited()).toEqual([]);
    expect(h.createAuditLogAsync).not.toHaveBeenCalled();
  });

  it.each(['act_within_policy', 'full_auto'])('a direct service call with %s (not selectable in this wave) is refused before any read or write', async (level) => {
    await expect(updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { assessmentAutonomy: level as never } }))
      .rejects.toMatchObject({ code: 'settings_out_of_bounds' });
    expect(callsOf('select')).toHaveLength(0);
    expect(callsOf('update')).toHaveLength(0);
  });

  it('a partner admin bundling the level with a budget change is refused whole: nothing written', async () => {
    h.results.push([grantRow({ grantorUserId: ADMIN })]);
    await expect(updateGrantSettings({ auth: auth({ partnerOrgAccess: 'all' }), grantId: 'g1', patch: { budgetCentsPerDay: 500, assessmentAutonomy: 'record_only' } }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(callsOf('update')).toHaveLength(0);
  });

  it('a change that does not touch the level leaves it out of the audit from/to', async () => {
    h.results.push([grantRow()], [grantRow({ floorTickMinutes: 60 })]);
    await updateGrantSettings({ auth: auth(), grantId: 'g1', patch: { floorTickMinutes: 60 } });
    const details = audited()[0]!.details as { from: object; to: object };
    expect(details.from).not.toHaveProperty('assessmentAutonomy');
    expect(details.to).not.toHaveProperty('assessmentAutonomy');
  });

  it('a grant carries its live level; a value outside the four reads as the lowest', async () => {
    h.results.push([
      grantRow({ id: 'a', currentRevisionId: null, assessmentAutonomy: 'record_only' }),
      grantRow({ id: 'b', currentRevisionId: null, assessmentAutonomy: 'ask' }),
      grantRow({ id: 'c', currentRevisionId: null, assessmentAutonomy: 'bogus' }),
    ]);
    const grants = await listGrants({ auth: auth(), view: 'mine' });
    expect(grants.map((g) => [g.id, g.assessmentAutonomy])).toEqual([['a', 'record_only'], ['b', 'ask'], ['c', 'record_only']]);
  });
});

describe('assessment autonomy (#12956 W01): no revision writer pins a level', () => {
  const scope = { partnerId: PARTNER, orgId: null };
  const revisionSnapshots = () => valuesInserted()
    .filter((v) => 'ceilingSnapshot' in v)
    .map((v) => v.ceilingSnapshot as Record<string, unknown>);

  it('createGrant and refreshGrant (with and without unattended reads) never pin a level', async () => {
    const writes: Array<[string, () => Promise<unknown>]> = [
      ['createGrant', () => {
        h.results.push([grantRow({ currentRevisionId: null })], [{ id: 'r1' }], [grantRow()]);
        return createGrant({ auth: auth(), scope, stepUpGrantId: 'step-1' });
      }],
      ['refreshGrant', () => {
        h.results.push([grantRow()], [{ maxRevision: 1 }], [{ id: 'r2' }], [grantRow({ currentRevisionId: 'r2' })]);
        return refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' });
      }],
      ['refreshGrant + unattendedReads', () => {
        h.results.push([grantRow()], [{ maxRevision: 1 }], [{ id: 'r2' }], [grantRow({ currentRevisionId: 'r2', unattendedReads: true })]);
        return refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', unattendedReads: true });
      }],
    ];
    for (const [label, write] of writes) {
      h.results.length = 0;
      h.calls.length = 0;
      await write();
      const snapshots = revisionSnapshots();
      expect(snapshots, label).toHaveLength(1);
      expect(snapshots[0], label).not.toHaveProperty('assessmentAutonomy');
    }
  });

  it('the preview a step-up binds to never pins a level either', async () => {
    for (const extra of [{}, { unattendedReads: true as const }]) {
      const preview = await previewGrantCeiling({ auth: auth(), scope, ...extra });
      expect(preview.ceilingSnapshot).not.toHaveProperty('assessmentAutonomy');
    }
  });

  it('services/wisp/grants.ts holds the only two wisp_grant_revisions inserts (a third writer is a review decision)', () => {
    const SRC = path.resolve(__dirname, '..', '..');
    const EE = path.resolve(SRC, '..', '..', '..', 'ee');
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name === '__tests__' || name === 'node_modules' || name === 'dist') continue;
          walk(full, out);
        } else if (name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(name) && !name.endsWith('.d.ts')) {
          out.push(full);
        }
      }
      return out;
    };
    const files = [...walk(SRC), ...(existsSync(EE) ? walk(EE) : [])];
    expect(files.length).toBeGreaterThan(100);
    const INSERT = /\binsert\(\s*(?:\w+\.)?wispGrantRevisions\s*\)|\bINSERT\s+INTO\s+(?:public\.)?wisp_grant_revisions\b/gi;
    const counts: Record<string, number> = {};
    for (const file of files) {
      const n = readFileSync(file, 'utf8').match(INSERT)?.length ?? 0;
      if (n > 0) counts[path.relative(SRC, file)] = n;
    }
    expect(counts).toEqual({ [path.join('services', 'wisp', 'grants.ts')]: 2 });
  });

  it("services/wisp/grants.ts refreshGrant and updateGrantSettings are the only writers of a grant's assessment autonomy", () => {
    const SRC = path.resolve(__dirname, '..', '..');
    const EE = path.resolve(SRC, '..', '..', '..', 'ee');
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name === '__tests__' || name === 'node_modules' || name === 'dist') continue;
          walk(full, out);
        } else if (name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(name) && !name.endsWith('.d.ts')) {
          out.push(full);
        }
      }
      return out;
    };
    /** The balanced-paren argument text starting at `open` (the index just after a `(`). */
    const argAt = (src: string, open: number): string => {
      let depth = 1;
      let i = open;
      while (i < src.length && depth > 0) {
        if (src[i] === '(') depth += 1;
        else if (src[i] === ')') depth -= 1;
        i += 1;
      }
      return src.slice(open, i - 1);
    };
    const enclosingFunction = (src: string, at: number): string =>
      [...src.slice(0, at).matchAll(/(?:async\s+)?function\s+(\w+)/g)].at(-1)?.[1] ?? '<module>';

    const files = [...walk(SRC), ...(existsSync(EE) ? walk(EE) : [])];
    expect(files.length).toBeGreaterThan(100);
    const UPDATE = /\bupdate\(\s*(?:\w+\.)?wispGrants\s*\)\s*\.set\(/g;
    const RAW = /\bUPDATE\s+(?:public\.)?wisp_grants\b[^;`]*?\bassessment_autonomy\b/gi;
    const writers: string[] = [];
    let updates = 0;
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      const rel = path.relative(SRC, file);
      for (const m of src.matchAll(UPDATE)) {
        updates += 1;
        const arg = argAt(src, m.index! + m[0].length).trim();
        // An inline object names the column itself; an identifier is followed
        // to its own assignments in the same file.
        const writes = /^\w+$/.test(arg)
          ? new RegExp(`\\b${arg}\\.assessmentAutonomy\\s*=|\\b${arg}\\b[^=;]*=\\s*\\{[^;]*\\bassessmentAutonomy\\b`).test(src)
          : /\bassessmentAutonomy\b/.test(arg);
        if (writes) writers.push(`${rel}:${enclosingFunction(src, m.index!)}`);
      }
      for (const m of src.matchAll(RAW)) writers.push(`${rel}:${enclosingFunction(src, m.index!)}`);
    }
    // Guard against a vacuous pass: the scan must see the grant updates.
    expect(updates).toBeGreaterThanOrEqual(5);
    // W03b (#12956, wave map C3): the step-up refresh is the one raise; the settings PATCH lowers.
    expect(writers).toEqual([
      `${path.join('services', 'wisp', 'grants.ts')}:refreshGrant`,
      `${path.join('services', 'wisp', 'grants.ts')}:updateGrantSettings`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// W03b (#12956, plan D10, B11, B27): raising and lowering the level
// ---------------------------------------------------------------------------

const OTHER_ORG = '66666666-6666-4666-8666-666666666666';

/** Every switch `wispActingAvailable` reads, with `orgIds` listed. Undone by vi.unstubAllEnvs(). */
function armActing(orgIds: string[]): void {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', orgIds.join(','));
}

describe('W03b: which levels a grant offers (one availability rule, B11)', () => {
  it('Record only and Ask always; Act within policy only while acting is available for an org the grant reaches', () => {
    expect(assessmentAutonomySelectableForReach([ORG])).toEqual(['record_only', 'ask']);
    armActing([ORG]);
    expect(assessmentAutonomySelectableForReach([ORG])).toEqual(['record_only', 'ask', 'act_within_policy']);
    expect(assessmentAutonomySelectableForReach([OTHER_ORG, ORG])).toEqual(['record_only', 'ask', 'act_within_policy']);
    expect(assessmentAutonomySelectableForReach([OTHER_ORG])).toEqual(['record_only', 'ask']);
    expect(assessmentAutonomySelectableForReach([])).toEqual(['record_only', 'ask']);
  });

  it('read at call time: the org dropped from the setting withdraws the offer in the same process', () => {
    armActing([ORG]);
    expect(assessmentAutonomySelectableForReach([ORG])).toContain('act_within_policy');
    vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', OTHER_ORG);
    expect(assessmentAutonomySelectableForReach([ORG])).not.toContain('act_within_policy');
    vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', ORG);
    vi.stubEnv('BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'false');
    expect(assessmentAutonomySelectableForReach([ORG])).not.toContain('act_within_policy');
  });

  const snap = (orgIds: string[]) => ({ version: 1, permissionKeys: [], orgIds, siteIds: null, toolAllowlist: null, deniedTools: [] });
  const grantOf = (id: string, orgId: string | null, currentRevisionId: string | null) =>
    ({ id, partnerId: PARTNER, grantorUserId: USER, orgId, currentRevisionId });

  it("each grant reaches its current revision's orgs that the grantor still reaches, clamped to an org-scoped grant's org (one read, one live term per grantor)", async () => {
    armActing([ORG]);
    h.computeLiveHumanTerm.mockResolvedValue({ ...LIVE, orgIds: [OTHER_ORG, ORG] });
    h.results.push([
      { id: 'r-scoped', grantId: 'scoped', ceilingSnapshot: snap([ORG]) },
      { id: 'r-scoped-2', grantId: 'scoped-other', ceilingSnapshot: snap([OTHER_ORG]) },
      { id: 'r-wide', grantId: 'wide', ceilingSnapshot: snap([OTHER_ORG, ORG]) },
      { id: 'r-other', grantId: 'wide-other', ceilingSnapshot: snap([OTHER_ORG]) },
    ]);
    const out = await assessmentAutonomySelectable([
      grantOf('scoped', ORG, 'r-scoped'),
      grantOf('scoped-other', OTHER_ORG, 'r-scoped-2'),
      grantOf('wide', null, 'r-wide'),
      grantOf('wide-other', null, 'r-other'),
      grantOf('wide-unpinned', null, null),
    ]);
    expect(Object.fromEntries(out)).toEqual({
      scoped: ['record_only', 'ask', 'act_within_policy'],
      'scoped-other': ['record_only', 'ask'],
      wide: ['record_only', 'ask', 'act_within_policy'],
      'wide-other': ['record_only', 'ask'],
      'wide-unpinned': ['record_only', 'ask'],
    });
    expect(callsOf('select')).toHaveLength(1);
    expect(h.computeLiveHumanTerm).toHaveBeenCalledTimes(1);
  });

  it('the grantor no longer reaches the enabled org: no Act, whatever the revision pinned', async () => {
    armActing([ORG]);
    h.computeLiveHumanTerm.mockResolvedValue({ ...LIVE, orgIds: [OTHER_ORG] });
    h.results.push([
      { id: 'r-wide', grantId: 'wide', ceilingSnapshot: snap([OTHER_ORG, ORG]) },
      { id: 'r-scoped', grantId: 'scoped', ceilingSnapshot: snap([ORG]) },
    ]);
    const out = await assessmentAutonomySelectable([grantOf('wide', null, 'r-wide'), grantOf('scoped', ORG, 'r-scoped')]);
    expect(Object.fromEntries(out)).toEqual({ wide: ['record_only', 'ask'], scoped: ['record_only', 'ask'] });
  });

  it("a failed live term, an unreadable revision or another grant's revision offers no Act", async () => {
    armActing([ORG]);
    h.computeLiveHumanTerm.mockResolvedValue({ ok: false, reason: 'grantor_access_lost' });
    h.results.push([{ id: 'r-wide', grantId: 'wide', ceilingSnapshot: snap([ORG]) }]);
    expect((await assessmentAutonomySelectable([grantOf('wide', null, 'r-wide')])).get('wide')).toEqual(['record_only', 'ask']);

    h.computeLiveHumanTerm.mockResolvedValue(LIVE);
    h.results.push([
      { id: 'r-bad', grantId: 'bad', ceilingSnapshot: { orgIds: [ORG] } },
      { id: 'r-theirs', grantId: 'someone-else', ceilingSnapshot: snap([ORG]) },
    ]);
    const out = await assessmentAutonomySelectable([grantOf('bad', null, 'r-bad'), grantOf('mine', null, 'r-theirs')]);
    expect(Object.fromEntries(out)).toEqual({ bad: ['record_only', 'ask'], mine: ['record_only', 'ask'] });
  });

  it('nothing pinned is available: no live term is computed', async () => {
    armActing([OTHER_ORG]);
    h.results.push([{ id: 'r1', grantId: 'scoped', ceilingSnapshot: snap([ORG]) }]);
    expect((await assessmentAutonomySelectable([grantOf('scoped', ORG, 'r1')])).get('scoped')).toEqual(['record_only', 'ask']);
    expect(h.computeLiveHumanTerm).not.toHaveBeenCalled();
  });
});

describe('W03b: the preview carries the level in the snapshot and its hash (B27)', () => {
  const scope = { partnerId: PARTNER, orgId: ORG };

  it('naming Act within policy while unavailable is level_not_available (no snapshot to store and clamp later)', async () => {
    await expect(previewGrantCeiling({ auth: auth(), scope, assessmentAutonomy: 'act_within_policy' }))
      .rejects.toMatchObject({ name: 'WispGrantError', code: 'level_not_available' });
    armActing([OTHER_ORG]);
    await expect(previewGrantCeiling({ auth: auth(), scope, assessmentAutonomy: 'act_within_policy' }))
      .rejects.toMatchObject({ code: 'level_not_available' });
  });

  it('naming it while available pins it, so the hash differs from the plain one', async () => {
    armActing([ORG]);
    const plain = await previewGrantCeiling({ auth: auth(), scope });
    const raised = await previewGrantCeiling({ auth: auth(), scope, assessmentAutonomy: 'act_within_policy' });
    expect(raised.ceilingSnapshot.assessmentAutonomy).toBe('act_within_policy');
    expect(raised.ceilingHash).toBe(ceilingSnapshotHash(raised.ceilingSnapshot));
    expect(raised.ceilingHash).not.toBe(plain.ceilingHash);
  });

  it('naming Ask or Record only pins nothing above Ask (the hash of a plain preview)', async () => {
    const plain = await previewGrantCeiling({ auth: auth(), scope });
    for (const level of ['ask', 'record_only'] as const) {
      const p = await previewGrantCeiling({ auth: auth(), scope, assessmentAutonomy: level });
      expect(p.ceilingSnapshot, level).not.toHaveProperty('assessmentAutonomy');
      expect(p.ceilingHash, level).toBe(plain.ceilingHash);
    }
  });

  it('a refresh preview naming no level copies the current pin, hashing exactly as the refresh will', async () => {
    h.results.push([grantRow({ orgId: ORG, assessmentAutonomy: 'act_within_policy', pinnedAssessmentAutonomy: 'act_within_policy' })]);
    const preview = await previewGrantCeiling({ auth: auth(), scope, refreshGrantId: 'g1' });
    expect(preview.ceilingSnapshot.assessmentAutonomy).toBe('act_within_policy');

    h.results.push(
      [grantRow({ orgId: ORG, assessmentAutonomy: 'act_within_policy', pinnedAssessmentAutonomy: 'act_within_policy' })],
      [{ maxRevision: 1 }], [{ id: 'r2' }],
      [grantRow({ orgId: ORG, currentRevisionId: 'r2', assessmentAutonomy: 'act_within_policy' })],
    );
    await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' });
    expect(h.consumeStepUpGrant.mock.calls[0]![1]).toMatchObject({
      resourceDigest: wispGrantResourceDigest({ grantorUserId: USER, partnerId: PARTNER, orgId: ORG, requestedCeilingHash: preview.ceilingHash }),
    });
  });

  it("a refresh preview by grant id alone evaluates the grant's own org scope, not the caller's partner-wide reach", async () => {
    armActing([OTHER_ORG]);
    h.computeLiveHumanTerm.mockResolvedValue({ ...LIVE, orgIds: [ORG, OTHER_ORG] });
    h.results.push([grantRow({ orgId: ORG })]);
    await expect(previewGrantCeiling({ auth: auth(), scope: { partnerId: PARTNER }, refreshGrantId: 'g1', assessmentAutonomy: 'act_within_policy' }))
      .rejects.toMatchObject({ code: 'level_not_available' });

    armActing([ORG]);
    h.results.push([grantRow({ orgId: ORG })]);
    const p = await previewGrantCeiling({ auth: auth(), scope: { partnerId: PARTNER }, refreshGrantId: 'g1' });
    expect(p.scope).toEqual({ partnerId: PARTNER, orgId: ORG });
    expect(p.ceilingSnapshot.orgIds).toEqual([ORG]);
  });

  it('a refresh preview naming another org than the grant’s own (or partner-wide for an org grant) is scope_mismatch', async () => {
    h.results.push([grantRow({ orgId: ORG })]);
    await expect(previewGrantCeiling({ auth: auth({ canAccessOrg: () => true }), scope: { partnerId: PARTNER, orgId: OTHER_ORG }, refreshGrantId: 'g1' }))
      .rejects.toMatchObject({ code: 'scope_mismatch' });
    h.results.push([grantRow({ orgId: ORG })]);
    await expect(previewGrantCeiling({ auth: auth(), scope: { partnerId: PARTNER, orgId: null }, refreshGrantId: 'g1' }))
      .rejects.toMatchObject({ code: 'scope_mismatch' });
    h.results.push([grantRow({ orgId: null })]);
    await expect(previewGrantCeiling({ auth: auth(), scope: { partnerId: PARTNER, orgId: ORG }, refreshGrantId: 'g1' }))
      .rejects.toMatchObject({ code: 'scope_mismatch' });
  });
});

describe('W03b: refresh is the only raise (B27)', () => {
  const RAISED = { orgId: ORG };

  it('Act within policy named while unavailable: level_not_available BEFORE the step-up is consumed, nothing written', async () => {
    h.results.push([grantRow(RAISED)]);
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', assessmentAutonomy: 'act_within_policy' }))
      .rejects.toMatchObject({ code: 'level_not_available' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(callsOf('insert')).toEqual([]);
    expect(callsOf('update')).toEqual([]);
  });

  it('a partner-wide grant: available for any org of the new pin', async () => {
    armActing([ORG]);
    h.computeLiveHumanTerm.mockResolvedValue({ ...LIVE, orgIds: [OTHER_ORG, ORG] });
    h.results.push([grantRow({ orgId: null })], [{ maxRevision: 1 }], [{ id: 'r2' }],
      [grantRow({ orgId: null, currentRevisionId: 'r2', assessmentAutonomy: 'act_within_policy' })]);
    await expect(refreshGrant({ auth: auth({ canAccessOrg: () => true }), grantId: 'g1', stepUpGrantId: 'step-1', assessmentAutonomy: 'act_within_policy' }))
      .resolves.toMatchObject({ assessmentAutonomy: 'act_within_policy' });
  });

  it('the raise pins the level on revision n+1, sets the live level in the compare-and-set, and audits from/to', async () => {
    armActing([ORG]);
    h.results.push([grantRow(RAISED)], [{ maxRevision: 1 }], [{ id: 'r2' }],
      [grantRow({ ...RAISED, currentRevisionId: 'r2', assessmentAutonomy: 'act_within_policy' })]);
    const g = await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', assessmentAutonomy: 'act_within_policy' });
    expect(g.assessmentAutonomy).toBe('act_within_policy');
    const snapshot = valuesInserted()[0]!.ceilingSnapshot as Record<string, unknown>;
    expect(snapshot.assessmentAutonomy).toBe('act_within_policy');
    expect(setsApplied()[0]).toMatchObject({ currentRevisionId: 'r2', assessmentAutonomy: 'act_within_policy' });
    // The proof bound the pinned ceiling, not the plain one.
    expect(h.consumeStepUpGrant.mock.calls[0]![1]).toMatchObject({
      resourceDigest: wispGrantResourceDigest({
        grantorUserId: USER, partnerId: PARTNER, orgId: ORG,
        requestedCeilingHash: ceilingSnapshotHash(snapshot as never),
      }),
    });
    expect(audited()).toContainEqual(expect.objectContaining({
      action: 'wisp.grant.refreshed',
      details: expect.objectContaining({ assessmentAutonomy: { from: 'ask', to: 'act_within_policy' } }),
    }));
  });

  it('a proof minted for the plain ceiling cannot raise', async () => {
    armActing([ORG]);
    const plain = await previewGrantCeiling({ auth: auth(), scope: { partnerId: PARTNER, orgId: ORG } });
    h.results.push([grantRow(RAISED)]);
    h.consumeStepUpGrant.mockImplementationOnce(async (_id: string, expected: { resourceDigest: string }) =>
      expected.resourceDigest === wispGrantResourceDigest({ grantorUserId: USER, partnerId: PARTNER, orgId: ORG, requestedCeilingHash: plain.ceilingHash }));
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', assessmentAutonomy: 'act_within_policy' }))
      .rejects.toMatchObject({ code: 'step_up_required' });
    expect(callsOf('insert')).toEqual([]);
  });

  it('2FA off: a refresh that pins a level above Ask is step_up_unavailable, never the pass-through; nothing consumed or written', async () => {
    armActing([ORG]);
    h.enable2fa.value = false;
    h.results.push([grantRow(RAISED)]);
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', assessmentAutonomy: 'act_within_policy' }))
      .rejects.toMatchObject({ code: 'step_up_unavailable' });
    // An unrelated refresh of an Act grant pins Act as well, so it is refused the same way.
    h.results.push([grantRow({ ...RAISED, assessmentAutonomy: 'act_within_policy', pinnedAssessmentAutonomy: 'act_within_policy' })]);
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' }))
      .rejects.toMatchObject({ code: 'step_up_unavailable' });
    expect(h.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(callsOf('insert')).toEqual([]);
  });

  it('2FA off: a refresh pinning nothing above Ask keeps the existing pass-through', async () => {
    h.enable2fa.value = false;
    h.results.push([grantRow(RAISED)], [{ maxRevision: 1 }], [{ id: 'r2' }], [grantRow({ ...RAISED, currentRevisionId: 'r2' })]);
    await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' });
    expect(valuesInserted()[0]!.factorProof).toMatchObject({ method: 'mfa_disabled' });
  });

  it('an unrelated refresh of an Act grant copies the pin and leaves the live level alone', async () => {
    h.results.push(
      [grantRow({ ...RAISED, assessmentAutonomy: 'act_within_policy', pinnedAssessmentAutonomy: 'act_within_policy' })],
      [{ maxRevision: 1 }], [{ id: 'r2' }],
      [grantRow({ ...RAISED, currentRevisionId: 'r2', assessmentAutonomy: 'act_within_policy' })],
    );
    // Availability is off: copying the pin is not a raise, so it is not refused.
    const g = await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1' });
    expect((valuesInserted()[0]!.ceilingSnapshot as Record<string, unknown>).assessmentAutonomy).toBe('act_within_policy');
    expect(setsApplied()[0]).not.toHaveProperty('assessmentAutonomy');
    expect(g.assessmentAutonomy).toBe('act_within_policy');
    expect(audited()[0]!.details).not.toHaveProperty('assessmentAutonomy');
  });

  it('the compare-and-set compares the values read before the step-up: status, switch, revision and level', async () => {
    armActing([ORG]);
    h.results.push([grantRow(RAISED)], [{ maxRevision: 1 }], [{ id: 'r2' }], []);
    await expect(refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', assessmentAutonomy: 'act_within_policy' }))
      .rejects.toMatchObject({ name: 'WispGrantError', code: 'grant_changed' });
    const where = callsOf('where').map((c) => new PgDialect().sqlToQuery(c.args[0] as SQL)).at(-1)!;
    expect(where.sql).toMatch(/"status" = \$/);
    expect(where.sql).toMatch(/"unattended_reads" = \$/);
    expect(where.sql).toMatch(/"current_revision_id" = \$/);
    expect(where.sql).toMatch(/"assessment_autonomy" = \$/);
    expect(where.params).toEqual(expect.arrayContaining(['active', false, 'r1', 'ask']));
  });

  it('every refresh makes a new revision, the re-raise included', async () => {
    armActing([ORG]);
    h.results.push([grantRow({ ...RAISED, assessmentAutonomy: 'act_within_policy', pinnedAssessmentAutonomy: 'act_within_policy' })],
      [{ maxRevision: 4 }], [{ id: 'r5' }], [grantRow({ ...RAISED, currentRevisionId: 'r5', assessmentAutonomy: 'act_within_policy' })]);
    await refreshGrant({ auth: auth(), grantId: 'g1', stepUpGrantId: 'step-1', assessmentAutonomy: 'act_within_policy' });
    expect(valuesInserted()[0]).toMatchObject({ revision: 5 });
  });
});
