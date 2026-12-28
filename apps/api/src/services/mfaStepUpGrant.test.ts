import { beforeEach, describe, expect, it, vi } from 'vitest';

const { redisMock, redisStore, ttls, getRedisMock } = vi.hoisted(() => {
  const redisStore = new Map<string, string>();
  const ttls = new Map<string, number>();
  const redisMock = {
    setex: vi.fn(async (k: string, ttl: number, v: string) => {
      redisStore.set(k, v);
      ttls.set(k, ttl);
    }),
    get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
    getdel: vi.fn(async (k: string) => {
      const v = redisStore.get(k) ?? null;
      redisStore.delete(k);
      ttls.delete(k);
      return v;
    }),
  };
  const getRedisMock = vi.fn<() => typeof redisMock | null>(() => redisMock);
  return { redisMock, redisStore, ttls, getRedisMock };
});

vi.mock('./redis', () => ({ getRedis: getRedisMock }));

import { mintStepUpGrant, validateStepUpGrant, consumeStepUpGrant, readStepUpGrant, rollbackResourceDigest, maintenanceResourceDigest, moveOrgResourceDigest, parkedAssignResourceDigest, parkedBulkAssignResourceDigest, passkeyRemovalResourceDigest, callerVerificationAdministrativeDigest, scriptLanePolicyResourceDigest, partnerScriptCeilingResourceDigest, stepUpGrantTtlSeconds, type StepUpOperation, type ScriptLaneWideningDelta } from './mfaStepUpGrant';
import { scriptLaneStepUpResource, partnerScriptCeilingStepUpResource } from '../routes/auth/schemas';
import { wispGrantResourceDigest } from './mfaStepUpGrant';
import { wispGrantStepUpResource, mfaStepUpSchema } from '../routes/auth/schemas';
import { createHash } from 'node:crypto';

const bind = (operation: StepUpOperation) => ({
  userId: 'user-1',
  operation,
  authEpoch: 1,
  mfaEpoch: 2,
  sid: 'sid-1',
	resourceDigest: '',
});

describe('rollbackResourceDigest', () => {
  it('hashes canonical rollback identity bytes', () => {
    expect(rollbackResourceDigest({ deviceId: 'device-1', currentVersion: '2.0.0', targetVersion: '1.9.0', reason: 'incident rollback' }))
      .toBe('sha256:2debd6cc76cd6b29a8a60e445bb2241e462a264a2448e2a59b7f9c72e282829f');
  });
});

// RMM-QA-176 D11 (T13): the maintenance digest is the ONE canonicalizer both
// the mint route and the maintenance routes call. Its canonical form is part
// of the security contract — a grant minted for one device set, reason and
// window must never validate for another, and two callers describing the SAME
// operator intent must produce byte-identical input.
describe('maintenanceResourceDigest', () => {
  const base = { deviceIds: ['b-2', 'a-1'], reason: '  scheduled patching  ', durationHours: 4 };

  it('is insensitive to deviceIds order', () => {
    expect(maintenanceResourceDigest({ ...base, deviceIds: ['a-1', 'b-2'] }))
      .toBe(maintenanceResourceDigest({ ...base, deviceIds: ['b-2', 'a-1'] }));
  });

  it('is insensitive to duplicate deviceIds', () => {
    expect(maintenanceResourceDigest({ ...base, deviceIds: ['a-1', 'b-2', 'a-1'] }))
      .toBe(maintenanceResourceDigest({ ...base, deviceIds: ['a-1', 'b-2'] }));
  });

  it('trims reason so the mint route and the maintenance route cannot disagree', () => {
    expect(maintenanceResourceDigest(base))
      .toBe(maintenanceResourceDigest({ ...base, reason: 'scheduled patching' }));
  });

  it('binds durationHours \u2014 a longer window is a different grant', () => {
    expect(maintenanceResourceDigest({ ...base, durationHours: 8 }))
      .not.toBe(maintenanceResourceDigest(base));
  });

  it('binds the device set \u2014 adding a device is a different grant', () => {
    expect(maintenanceResourceDigest({ ...base, deviceIds: ['a-1', 'b-2', 'c-3'] }))
      .not.toBe(maintenanceResourceDigest(base));
  });

  it('binds the reason \u2014 a different justification is a different grant', () => {
    expect(maintenanceResourceDigest({ ...base, reason: 'hardware swap' }))
      .not.toBe(maintenanceResourceDigest(base));
  });

  it('emits the sha256: prefixed shape the grant store compares literally', () => {
    expect(maintenanceResourceDigest(base)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

// Device move-org step-up (spec 2026-09-18 D2): the ONE canonicaliser the mint
// route and the move route both call. A grant minted for one move intent must
// never validate for another, and two callers describing the SAME intent must
// hash byte-identically — including when one omits acceptCurrencyMismatch and
// the other sends `false`.
describe('moveOrgResourceDigest', () => {
  const base = {
    deviceId: '55555555-5555-4555-8555-555555555555',
    targetOrgId: '22222222-2222-4222-8222-222222222222',
    targetSiteId: '44444444-4444-4444-8444-444444444444',
  };

  it('treats an omitted acceptCurrencyMismatch as false', () => {
    expect(moveOrgResourceDigest(base)).toBe(moveOrgResourceDigest({ ...base, acceptCurrencyMismatch: false }));
  });

  it('is insensitive to input key order', () => {
    const reordered = { targetSiteId: base.targetSiteId, targetOrgId: base.targetOrgId, deviceId: base.deviceId };
    expect(moveOrgResourceDigest(reordered)).toBe(moveOrgResourceDigest(base));
  });

  it('binds acceptCurrencyMismatch — accepting a billing consequence is a different grant', () => {
    expect(moveOrgResourceDigest({ ...base, acceptCurrencyMismatch: true })).not.toBe(moveOrgResourceDigest(base));
  });

  it('binds the device', () => {
    expect(moveOrgResourceDigest({ ...base, deviceId: '55555555-5555-4555-8555-555555555556' })).not.toBe(moveOrgResourceDigest(base));
  });

  it('binds the target organization', () => {
    expect(moveOrgResourceDigest({ ...base, targetOrgId: '22222222-2222-4222-8222-222222222223' })).not.toBe(moveOrgResourceDigest(base));
  });

  it('binds the target site', () => {
    expect(moveOrgResourceDigest({ ...base, targetSiteId: '44444444-4444-4444-8444-444444444445' })).not.toBe(moveOrgResourceDigest(base));
  });

  it('emits the sha256: prefixed shape the grant store compares literally', () => {
    expect(moveOrgResourceDigest(base)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('parkedAssignResourceDigest', () => {
  const base = {
    deviceId: '55555555-5555-4555-8555-555555555555',
    targetOrgId: '22222222-2222-4222-8222-222222222222',
    targetSiteId: '44444444-4444-4444-8444-444444444444',
  };

  it('is stable and insensitive to input key order', () => {
    const reordered = { targetSiteId: base.targetSiteId, targetOrgId: base.targetOrgId, deviceId: base.deviceId };
    expect(parkedAssignResourceDigest(reordered)).toBe(parkedAssignResourceDigest(base));
    expect(parkedAssignResourceDigest(base)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('binds each field', () => {
    expect(parkedAssignResourceDigest({ ...base, deviceId: '55555555-5555-4555-8555-555555555556' })).not.toBe(parkedAssignResourceDigest(base));
    expect(parkedAssignResourceDigest({ ...base, targetOrgId: '22222222-2222-4222-8222-222222222223' })).not.toBe(parkedAssignResourceDigest(base));
    expect(parkedAssignResourceDigest({ ...base, targetSiteId: '44444444-4444-4444-8444-444444444445' })).not.toBe(parkedAssignResourceDigest(base));
  });

  it('never equals the move-org digest for the same values', () => {
    expect(parkedAssignResourceDigest(base)).not.toBe(moveOrgResourceDigest(base));
  });
});

describe('parkedBulkAssignResourceDigest', () => {
  const a = { deviceId: '11111111-1111-4111-8111-111111111111', targetOrgId: '22222222-2222-4222-8222-222222222222', targetSiteId: '33333333-3333-4333-8333-333333333333' };
  const b = { deviceId: '44444444-4444-4444-8444-444444444444', targetOrgId: '22222222-2222-4222-8222-222222222222', targetSiteId: '33333333-3333-4333-8333-333333333333' };
  const c = { deviceId: '66666666-6666-4666-8666-666666666666', targetOrgId: '77777777-7777-4777-8777-777777777777', targetSiteId: '88888888-8888-4888-8888-888888888888' };

  it('sorts by deviceId, so item order does not matter', () => {
    expect(parkedBulkAssignResourceDigest([b, a, c])).toBe(parkedBulkAssignResourceDigest([a, b, c]));
  });

  it('changes when an item is added, removed or changed', () => {
    const digest = parkedBulkAssignResourceDigest([a, b]);
    expect(parkedBulkAssignResourceDigest([a, b, c])).not.toBe(digest);
    expect(parkedBulkAssignResourceDigest([a])).not.toBe(digest);
    expect(parkedBulkAssignResourceDigest([a, { ...b, targetSiteId: c.targetSiteId }])).not.toBe(digest);
  });

  it('a one-item batch never equals the single-assignment digest for that item', () => {
    expect(parkedBulkAssignResourceDigest([a])).not.toBe(parkedAssignResourceDigest(a));
  });
});

describe('scriptLanePolicyResourceDigest (#5612 W04)', () => {
  it('binds the org AND the requested value AND the reset flag', () => {
    const a = scriptLanePolicyResourceDigest({ orgId: 'org-1', unattendedEnabled: true });
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(a).toBe(scriptLanePolicyResourceDigest({ orgId: 'org-1', unattendedEnabled: true, reset: false }));
    expect(a).not.toBe(scriptLanePolicyResourceDigest({ orgId: 'org-1', unattendedEnabled: false }));
    expect(a).not.toBe(scriptLanePolicyResourceDigest({ orgId: 'org-2', unattendedEnabled: true }));
    expect(a).not.toBe(scriptLanePolicyResourceDigest({ orgId: 'org-1', unattendedEnabled: true, reset: true }));
  });
});

describe('script-lane widening digest no longer binds reviewerModel (W08, #7606)', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const PARTNER = '22222222-2222-4222-8222-222222222222';
  // What the routes build server-side on the REDEEM side (effectiveGrantValues / computeWidening).
  const widening: ScriptLaneWideningDelta = {
    maxUnattendedRiskTier: 'low',
    unattendedAllowedClasses: ['services', 'dns_cache'],
    maxUnattendedPerHour: 1,
    protectedResourcesEmptied: false,
    protectedResources: { services: ['spooler'], paths: [], registryKeys: [], deviceTags: [] },
    proposingEnabled: true,
  };
  // What a cached pre-W08 client still sends on the MINT side (POST /auth/mfa/step-up).
  const staleClientWidening = { ...widening, unattendedAllowedClasses: ['dns_cache', 'services'], reviewerModel: 'claude-x' };

  it('an extra reviewerModel key on the delta cannot change the digest', () => {
    const withKey = { ...widening, reviewerModel: null } as unknown as ScriptLaneWideningDelta;
    expect(scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening: withKey }))
      .toBe(scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening }));
    expect(partnerScriptCeilingResourceDigest({ partnerId: PARTNER, unattendedAllowed: true, widening: withKey }))
      .toBe(partnerScriptCeilingResourceDigest({ partnerId: PARTNER, unattendedAllowed: true, widening }));
  });

  it('org lane: the minted digest (client resource parsed by the step-up schema) equals the redeemed one (server-built delta)', () => {
    const minted = scriptLaneStepUpResource.parse({ orgId: ORG, unattendedEnabled: true, widening: staleClientWidening });
    expect(minted.widening).not.toHaveProperty('reviewerModel');
    expect(scriptLanePolicyResourceDigest(minted))
      .toBe(scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening }));
  });

  it('partner ceiling: the minted digest equals the redeemed one', () => {
    const minted = partnerScriptCeilingStepUpResource.parse({ partnerId: PARTNER, unattendedAllowed: true, widening: staleClientWidening });
    expect(minted.widening).not.toHaveProperty('reviewerModel');
    expect(partnerScriptCeilingResourceDigest(minted))
      .toBe(partnerScriptCeilingResourceDigest({ partnerId: PARTNER, unattendedAllowed: true, widening }));
  });

  it('every bound widening value still changes the digest', () => {
    const base = scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening });
    for (const changed of [
      { maxUnattendedRiskTier: 'medium' },
      { unattendedAllowedClasses: ['services'] },
      { maxUnattendedPerHour: 2 },
      { protectedResourcesEmptied: true },
      { proposingEnabled: false },
    ]) {
      expect(scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening: { ...widening, ...changed } })).not.toBe(base);
    }
  });
});

describe('script-lane widening digest binds the resulting protected resources', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const PARTNER = '22222222-2222-4222-8222-222222222222';
  const widening = (protectedResources: ScriptLaneWideningDelta['protectedResources']): ScriptLaneWideningDelta => ({
    maxUnattendedRiskTier: 'low',
    unattendedAllowedClasses: ['services'],
    maxUnattendedPerHour: 1,
    protectedResourcesEmptied: false,
    protectedResources,
    proposingEnabled: true,
  });
  const keepWuauserv = { services: ['wuauserv'], paths: ['C:\\Keep'], registryKeys: [], deviceTags: [] };
  const keepSpooler = { services: ['spooler'], paths: ['C:\\Keep'], registryKeys: [], deviceTags: [] };

  it('two saves that keep different protected entries produce different digests', () => {
    expect(scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening: widening(keepWuauserv) }))
      .not.toBe(scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening: widening(keepSpooler) }));
    expect(partnerScriptCeilingResourceDigest({ partnerId: PARTNER, unattendedAllowed: true, widening: widening(keepWuauserv) }))
      .not.toBe(partnerScriptCeilingResourceDigest({ partnerId: PARTNER, unattendedAllowed: true, widening: widening(keepSpooler) }));
  });

  it('entry order and duplicates do not change the digest', () => {
    const a = widening({ services: ['b', 'a'], paths: [], registryKeys: ['k'], deviceTags: ['t2', 't1', 't1'] });
    const b = widening({ services: ['a', 'b'], paths: [], registryKeys: ['k'], deviceTags: ['t1', 't2'] });
    expect(scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening: a }))
      .toBe(scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening: b }));
  });

  it('the step-up schema refuses a widening resource without the resulting protected resources', () => {
    const { protectedResources: _omit, ...withoutResources } = widening(keepWuauserv);
    expect(scriptLaneStepUpResource.safeParse({ orgId: ORG, unattendedEnabled: true, widening: withoutResources }).success).toBe(false);
    expect(partnerScriptCeilingStepUpResource.safeParse({ partnerId: PARTNER, unattendedAllowed: true, widening: withoutResources }).success).toBe(false);
  });

  it('the minted digest equals the redeemed one when the same entries are sent', () => {
    const minted = scriptLaneStepUpResource.parse({ orgId: ORG, unattendedEnabled: true, widening: widening(keepWuauserv) });
    expect(scriptLanePolicyResourceDigest(minted))
      .toBe(scriptLanePolicyResourceDigest({ orgId: ORG, unattendedEnabled: true, widening: widening(keepWuauserv) }));
  });
});

describe('passkeyRemovalResourceDigest', () => {
  it('is deterministic and isolates different passkey rows', () => {
    const first = passkeyRemovalResourceDigest('10000000-0000-4000-8000-000000000009');
    expect(first).toBe(passkeyRemovalResourceDigest('10000000-0000-4000-8000-000000000009'));
    expect(first).not.toBe(passkeyRemovalResourceDigest('20000000-0000-4000-8000-000000000009'));
  });
});

describe('mfaStepUpGrant', () => {
  beforeEach(() => {
    redisStore.clear();
    ttls.clear();
    vi.clearAllMocks();
    getRedisMock.mockReturnValue(redisMock);
  });

  describe('mintStepUpGrant', () => {
    it('writes mfa:stepup:<id> with a 300s TTL and returns the id', async () => {
      const b = bind('add_factor');
      const id = await mintStepUpGrant(b);
      expect(id).toBeTruthy();
      const key = `mfa:stepup:${id}`;
      expect(redisStore.has(key)).toBe(true);
      expect(ttls.get(key)).toBe(300);
      expect(JSON.parse(redisStore.get(key)!)).toEqual(b);
    });

    // #5601 (Todd, 2026-09-11): the one multi-use operation gets a shorter
    // window than the single-use default. Both numbers are pinned so a change
    // to either is a deliberate edit here too.
    it('writes approval_decide with a 120s TTL while every other operation keeps 300s', async () => {
      const grantId = await mintStepUpGrant(bind('approval_decide'));
      expect(ttls.get(`mfa:stepup:${grantId}`)).toBe(120);
      const other = await mintStepUpGrant(bind('device_maintenance'));
      expect(ttls.get(`mfa:stepup:${other}`)).toBe(300);
      expect(stepUpGrantTtlSeconds('approval_decide')).toBe(120);
      expect(stepUpGrantTtlSeconds('add_factor')).toBe(300);
    });

    it('returns null when Redis is down', async () => {
      getRedisMock.mockReturnValue(null);
      const id = await mintStepUpGrant(bind('add_factor'));
      expect(id).toBeNull();
    });

    it('fails closed when the Redis write rejects', async () => {
      redisMock.setex.mockRejectedValueOnce(new Error('redis write failed'));
      await expect(mintStepUpGrant(bind('add_factor'))).resolves.toBeNull();
    });
  });

  describe('validateStepUpGrant', () => {
    it('returns false when the id does not exist', async () => {
      const ok = await validateStepUpGrant('nonexistent-id', bind('add_factor'));
      expect(ok).toBe(false);
    });

    it.each([
      ['userId', { ...bind('add_factor'), userId: 'other-user' }],
      ['authEpoch', { ...bind('add_factor'), authEpoch: 999 }],
      ['mfaEpoch', { ...bind('add_factor'), mfaEpoch: 999 }],
      ['sid', { ...bind('add_factor'), sid: 'other-sid' }],
    ])('returns false on a %s mismatch', async (_field, mismatchedBind) => {
      const id = await mintStepUpGrant(bind('add_factor'));
      const ok = await validateStepUpGrant(id!, mismatchedBind);
      expect(ok).toBe(false);
    });

    it('returns false when Redis is null', async () => {
      const id = await mintStepUpGrant(bind('add_factor'));
      getRedisMock.mockReturnValue(null);
      const ok = await validateStepUpGrant(id!, bind('add_factor'));
      expect(ok).toBe(false);
    });

    it('fails closed after expiry and on a Redis read error', async () => {
      const id = await mintStepUpGrant(bind('add_factor'));
      redisStore.delete(`mfa:stepup:${id}`);
      await expect(validateStepUpGrant(id!, bind('add_factor'))).resolves.toBe(false);
      redisMock.get.mockRejectedValueOnce(new Error('redis read failed'));
      await expect(validateStepUpGrant('any-id', bind('add_factor'))).resolves.toBe(false);
    });
  });

  describe('consumeStepUpGrant', () => {
    it('returns false on a single-field mismatch (sid)', async () => {
      const id = await mintStepUpGrant(bind('add_factor'));
      const ok = await consumeStepUpGrant(id!, { ...bind('add_factor'), sid: 'other-sid' });
      expect(ok).toBe(false);
    });

		it('binds an agent rollback grant to the exact resource and consumes it once under parallel replay', async () => {
			const rollbackBind = { ...bind('add_factor'), operation: 'agent_rollback' as const, resourceDigest: 'sha256:resource-a' };
			const id = await mintStepUpGrant(rollbackBind);
			await expect(validateStepUpGrant(id!, { ...rollbackBind, resourceDigest: 'sha256:resource-b' })).resolves.toBe(false);
			const outcomes = await Promise.all(Array.from({ length: 8 }, () => consumeStepUpGrant(id!, rollbackBind)));
			expect(outcomes.filter(Boolean)).toHaveLength(1);
		});

    it('returns false when Redis is null', async () => {
      const id = await mintStepUpGrant(bind('add_factor'));
      getRedisMock.mockReturnValue(null);
      const ok = await consumeStepUpGrant(id!, bind('add_factor'));
      expect(ok).toBe(false);
    });

    it('fails closed when Redis getdel rejects', async () => {
      redisMock.getdel.mockRejectedValueOnce(new Error('redis consume failed'));
      await expect(consumeStepUpGrant('any-id', bind('add_factor'))).resolves.toBe(false);
    });
  });
});

describe('mfaStepUpGrant operation isolation', () => {
  beforeEach(() => {
    redisStore.clear();
    ttls.clear();
    vi.clearAllMocks();
    getRedisMock.mockReturnValue(redisMock);
  });

  it('mints and consumes a register_approver_device grant', async () => {
    const id = await mintStepUpGrant(bind('register_approver_device'));
    expect(id).toBeTruthy();
    await expect(validateStepUpGrant(id!, bind('register_approver_device'))).resolves.toBe(true);
    await expect(consumeStepUpGrant(id!, bind('register_approver_device'))).resolves.toBe(true);
    // single-use: second consume fails
    await expect(consumeStepUpGrant(id!, bind('register_approver_device'))).resolves.toBe(false);
  });

  it('an add_factor grant can never validate/consume as register_approver_device (and vice versa)', async () => {
    const addFactor = await mintStepUpGrant(bind('add_factor'));
    const register = await mintStepUpGrant(bind('register_approver_device'));
    await expect(validateStepUpGrant(addFactor!, bind('register_approver_device'))).resolves.toBe(false);
    await expect(consumeStepUpGrant(addFactor!, bind('register_approver_device'))).resolves.toBe(false);
    await expect(validateStepUpGrant(register!, bind('add_factor'))).resolves.toBe(false);
    // getdel deletes on mismatch — pinning current behavior: the failed
    // cross-operation consume attempt above still destroys the register
    // grant, so even a subsequent same-operation validate below also fails.
    await expect(consumeStepUpGrant(register!, bind('add_factor'))).resolves.toBe(false);
    await expect(validateStepUpGrant(register!, bind('register_approver_device'))).resolves.toBe(false);
  });

  it('isolates recovery-code rotation from factor-addition grants', async () => {
    const addFactor = await mintStepUpGrant(bind('add_factor'));
    const rotate = await mintStepUpGrant(bind('rotate_recovery_codes'));

    await expect(validateStepUpGrant(addFactor!, bind('rotate_recovery_codes'))).resolves.toBe(false);
    await expect(validateStepUpGrant(rotate!, bind('add_factor'))).resolves.toBe(false);
    await expect(consumeStepUpGrant(rotate!, bind('rotate_recovery_codes'))).resolves.toBe(true);
    await expect(consumeStepUpGrant(rotate!, bind('rotate_recovery_codes'))).resolves.toBe(false);
  });

  it('validate is non-consuming', async () => {
    const id = await mintStepUpGrant(bind('register_approver_device'));
    await expect(validateStepUpGrant(id!, bind('register_approver_device'))).resolves.toBe(true);
    await expect(validateStepUpGrant(id!, bind('register_approver_device'))).resolves.toBe(true);
    // Non-consuming: the record is still present afterward.
    expect(redisStore.has(`mfa:stepup:${id}`)).toBe(true);
  });

  // #4045: the SSO re-auth callback now mints one of TWO purposes. Each must be
  // useless for the other — an IdP login that proved "enroll my first factor"
  // must never authorize removing one, and vice versa — and the new purpose
  // gets the same single-use / user / session / epoch binding as every other.
  describe('sso_reauth_manage_factor (#4045)', () => {
    // Mint-site shape from routes/sso.ts: no resourceDigest.
    const ssoBind = (overrides: Partial<ReturnType<typeof bind>> = {}) => {
      const { resourceDigest: _omit, ...rest } = bind('sso_reauth_manage_factor');
      return { ...rest, ...overrides };
    };

    it('validates non-consumingly, then consumes exactly once (reuse fails)', async () => {
      const id = await mintStepUpGrant(ssoBind());
      await expect(validateStepUpGrant(id!, ssoBind())).resolves.toBe(true);
      await expect(consumeStepUpGrant(id!, ssoBind())).resolves.toBe(true);
      await expect(consumeStepUpGrant(id!, ssoBind())).resolves.toBe(false);
      await expect(validateStepUpGrant(id!, ssoBind())).resolves.toBe(false);
    });

    it('is not usable as enroll_first_factor, and an enroll_first_factor grant is not usable as it', async () => {
      const manage = await mintStepUpGrant(ssoBind());
      const enroll = await mintStepUpGrant(ssoBind({ operation: 'enroll_first_factor' }));
      await expect(validateStepUpGrant(manage!, ssoBind({ operation: 'enroll_first_factor' }))).resolves.toBe(false);
      await expect(validateStepUpGrant(enroll!, ssoBind())).resolves.toBe(false);
      await expect(consumeStepUpGrant(enroll!, ssoBind())).resolves.toBe(false);
    });

    it('is not usable as any existing-factor operation (it can never stand in for the factor proof)', async () => {
      const manage = await mintStepUpGrant(ssoBind());
      for (const op of ['rotate_recovery_codes', 'delete_passkey', 'add_factor'] as const) {
        await expect(validateStepUpGrant(manage!, ssoBind({ operation: op }))).resolves.toBe(false);
      }
    });

    it("rejects another user's grant", async () => {
      const id = await mintStepUpGrant(ssoBind());
      await expect(validateStepUpGrant(id!, ssoBind({ userId: 'user-2' }))).resolves.toBe(false);
      await expect(consumeStepUpGrant(id!, ssoBind({ userId: 'user-2' }))).resolves.toBe(false);
    });

    it('rejects a stale grant after a factor or auth change (epoch bump) or from another session', async () => {
      const a = await mintStepUpGrant(ssoBind());
      const b = await mintStepUpGrant(ssoBind());
      const s = await mintStepUpGrant(ssoBind());
      await expect(validateStepUpGrant(a!, ssoBind({ mfaEpoch: 3 }))).resolves.toBe(false);
      await expect(validateStepUpGrant(b!, ssoBind({ authEpoch: 2 }))).resolves.toBe(false);
      await expect(validateStepUpGrant(s!, ssoBind({ sid: 'sid-2' }))).resolves.toBe(false);
    });

    it('expires on the default 300s TTL', async () => {
      const id = await mintStepUpGrant(ssoBind());
      expect(ttls.get(`mfa:stepup:${id}`)).toBe(300);
      expect(stepUpGrantTtlSeconds('sso_reauth_manage_factor')).toBe(300);
    });
  });
});

/**
 * #5601: the server-written `context` payload that lets a multi-use
 * `approval_decide` grant carry WHAT its original ceremony achieved across the
 * reuse window.
 */
describe('readStepUpGrant', () => {
  it('returns the stored context when the binding matches', async () => {
    const id = await mintStepUpGrant(bind('add_factor'), { level: 3, at: 123 });
    await expect(readStepUpGrant(id!, bind('add_factor'))).resolves.toEqual({
      context: { level: 3, at: 123 },
    });
  });

  it('is non-consuming, so one grant serves many redeems', async () => {
    const id = await mintStepUpGrant(bind('add_factor'), { level: 3 });
    await expect(readStepUpGrant(id!, bind('add_factor'))).resolves.not.toBeNull();
    await expect(readStepUpGrant(id!, bind('add_factor'))).resolves.not.toBeNull();
    expect(redisStore.has(`mfa:stepup:${id}`)).toBe(true);
  });

  it('refuses — and does NOT leak the context — on a binding mismatch', async () => {
    const id = await mintStepUpGrant(bind('add_factor'), { level: 3 });
    await expect(readStepUpGrant(id!, bind('rotate_recovery_codes'))).resolves.toBeNull();
    await expect(
      readStepUpGrant(id!, { ...bind('add_factor'), sid: 'sid-2' }),
    ).resolves.toBeNull();
    await expect(
      readStepUpGrant(id!, { ...bind('add_factor'), authEpoch: 99 }),
    ).resolves.toBeNull();
  });

  it('reports an absent context as undefined rather than failing', async () => {
    // Grants minted by every pre-#5601 operation store no context at all; they
    // must stay readable rather than being mistaken for corrupt records.
    const id = await mintStepUpGrant(bind('add_factor'));
    await expect(readStepUpGrant(id!, bind('add_factor'))).resolves.toEqual({
      context: undefined,
    });
  });

  it('returns null for an unknown id', async () => {
    await expect(readStepUpGrant('no-such-grant', bind('add_factor'))).resolves.toBeNull();
  });

  // The context is server-written payload, NOT something a caller presents, so
  // including it in the equality check would make a legitimate redeem fail.
  it('does not make the context part of the binding', async () => {
    const id = await mintStepUpGrant(bind('add_factor'), { anything: 'at all' });
    await expect(validateStepUpGrant(id!, bind('add_factor'))).resolves.toBe(true);
  });
});

describe('callerVerificationAdministrativeDigest', () => {
  it('binds administrative step-up to org, tenant, OID and trimmed reason', () => {
    const input = {
      orgId: '11111111-1111-4111-8111-111111111111',
      entraTenantId: '22222222-2222-4222-8222-222222222222',
      entraOid: '33333333-3333-4333-8333-333333333333',
      reason: 'Confirmed offboarding request',
    };
    const digest = callerVerificationAdministrativeDigest(input);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(callerVerificationAdministrativeDigest({ ...input, reason: ` ${input.reason} ` })).toBe(digest);
    for (const key of ['orgId', 'entraTenantId', 'entraOid', 'reason'] as const) {
      expect(callerVerificationAdministrativeDigest({ ...input, [key]: input[key] + 'x' })).not.toBe(digest);
    }
  });
});

describe('wisp_grant step-up (Wisp design §4.2, W02)', () => {
  it('wisp_grant grants live 10 minutes', () => {
    expect(stepUpGrantTtlSeconds('wisp_grant')).toBe(600);
  });

  it('wisp_grant digest binds grantor, partner, scope and the requested ceiling', () => {
    const base = { grantorUserId: 'u1', partnerId: 'p1', orgId: null, requestedCeilingHash: 'a'.repeat(64) };
    expect(wispGrantResourceDigest(base)).toBe(
      `sha256:${createHash('sha256').update(`u1:p1:*:${'a'.repeat(64)}`).digest('hex')}`,
    );
    expect(wispGrantResourceDigest({ ...base, orgId: 'o1' })).not.toBe(wispGrantResourceDigest(base));
    expect(wispGrantResourceDigest({ ...base, requestedCeilingHash: 'b'.repeat(64) })).not.toBe(wispGrantResourceDigest(base));
    expect(wispGrantResourceDigest({ ...base, grantorUserId: 'u2' })).not.toBe(wispGrantResourceDigest(base));
    expect(wispGrantResourceDigest({ ...base, partnerId: 'p2' })).not.toBe(wispGrantResourceDigest(base));
  });

  it('the resource schema is strict and requires a 64-hex ceiling hash', () => {
    const ok = { partnerId: '11111111-1111-4111-8111-111111111111', orgId: null, requestedCeilingHash: 'c'.repeat(64) };
    expect(wispGrantStepUpResource.safeParse(ok).success).toBe(true);
    expect(wispGrantStepUpResource.safeParse({ ...ok, requestedCeilingHash: 'z'.repeat(64) }).success).toBe(false);
    // The grantor is always the caller; a body field naming one is refused.
    expect(wispGrantStepUpResource.safeParse({ ...ok, grantorUserId: 'u1' }).success).toBe(false);
  });

  it('a wisp_grant resource survives the step-up body union intact', () => {
    const resource = { partnerId: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222', requestedCeilingHash: 'd'.repeat(64) };
    const parsed = mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'wisp_grant', resource });
    expect(parsed.resource).toEqual(resource);
  });
});

describe('deviceReattachResourceDigest (#8318 §8)', () => {
  const base = {
    sourceDeviceId: '00000000-0000-4000-8000-000000000001',
    targetDeviceId: '00000000-0000-4000-8000-000000000002',
    targetVersion: 'v'.repeat(43),
    evidenceLevel: 'hint' as const,
    restoreDecommissioned: false,
  };

  it('changes with every bound field', async () => {
    const { deviceReattachResourceDigest } = await import('./mfaStepUpGrant');
    const digest = deviceReattachResourceDigest(base);
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    const variants = [
      { ...base, sourceDeviceId: '00000000-0000-4000-8000-000000000003' },
      { ...base, targetDeviceId: '00000000-0000-4000-8000-000000000003' },
      // Swapping the roles is a different reattach.
      { ...base, sourceDeviceId: base.targetDeviceId, targetDeviceId: base.sourceDeviceId },
      { ...base, targetVersion: 'w'.repeat(43) },
      { ...base, evidenceLevel: 'tpm_continuity' as const },
      { ...base, restoreDecommissioned: true },
    ];
    for (const variant of variants) expect(deviceReattachResourceDigest(variant)).not.toBe(digest);
  });

  it('is never equal to another operation\'s digest over the same device ids', async () => {
    const { deviceReattachResourceDigest, forceRebootResourceDigest } = await import('./mfaStepUpGrant');
    expect(deviceReattachResourceDigest(base)).not.toBe(forceRebootResourceDigest({ deviceId: base.targetDeviceId }));
  });

  it('a grant minted for device_reattach is consumed only by the same binding, and only once', async () => {
    const { deviceReattachResourceDigest } = await import('./mfaStepUpGrant');
    const binding = { ...bind('device_reattach'), resourceDigest: deviceReattachResourceDigest(base) };
    const id = await mintStepUpGrant(binding);
    expect(id).toBeTruthy();
    expect(await validateStepUpGrant(id!, { ...binding, resourceDigest: deviceReattachResourceDigest({ ...base, targetVersion: 'w'.repeat(43) }) })).toBe(false);
    expect(await validateStepUpGrant(id!, { ...binding, operation: 'device_force_reboot' })).toBe(false);
    expect(await consumeStepUpGrant(id!, binding)).toBe(true);
    expect(await consumeStepUpGrant(id!, binding)).toBe(false);
  });
});

describe('wisp_acknowledge_failures step-up (#12956 W02, R9)', () => {
  const ORG = '33333333-3333-4333-8333-333333333333';
  const A = { intentId: '44444444-4444-4444-8444-444444444444', kind: 'failed' as const, adverseAt: '2026-12-01T10:00:00.123456Z' };
  const B = { intentId: '55555555-5555-4555-8555-555555555555', kind: 'did_not_hold' as const, adverseAt: '2026-12-01T11:00:00.000001Z' };
  const base = { orgId: ORG, opKey: 'manage_services:restart', attempts: [A, B], reason: 'Restarted it by hand' };

  it('binds exactly the attempts and the reason', async () => {
    const { wispAcknowledgeResourceDigest } = await import('./mfaStepUpGrant');
    const digest = wispAcknowledgeResourceDigest(base);
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    const variants = [
      { ...base, orgId: '66666666-6666-4666-8666-666666666666' },
      { ...base, opKey: 'manage_services:stop' },
      { ...base, opKey: 'Manage_services:restart' },
      // One attempt fewer, one more, or any field of one attempt changed.
      { ...base, attempts: [A] },
      { ...base, attempts: [A, B, { ...A, intentId: '77777777-7777-4777-8777-777777777777' }] },
      { ...base, attempts: [{ ...A, kind: 'did_not_hold' as const }, B] },
      // A microsecond apart is a different attempt time.
      { ...base, attempts: [{ ...A, adverseAt: '2026-12-01T10:00:00.123457Z' }, B] },
      { ...base, reason: 'Restarted it by hand again' },
      { ...base, reason: 'restarted it by hand' },
    ];
    for (const variant of variants) expect(wispAcknowledgeResourceDigest(variant)).not.toBe(digest);
  });

  it('is independent of the order the attempts are listed in, of id case, and of reason padding', async () => {
    const { wispAcknowledgeResourceDigest } = await import('./mfaStepUpGrant');
    const digest = wispAcknowledgeResourceDigest(base);
    expect(wispAcknowledgeResourceDigest({ ...base, attempts: [B, A] })).toBe(digest);
    expect(wispAcknowledgeResourceDigest({ ...base, orgId: ORG.toUpperCase(), attempts: [{ ...A, intentId: A.intentId.toUpperCase() }, B] })).toBe(digest);
    expect(wispAcknowledgeResourceDigest({ ...base, reason: `  ${base.reason}\n` })).toBe(digest);
  });

  it('binds an attempt shown as unconfirmed (W03b, plan D7): its kind is part of the digest', async () => {
    const { wispAcknowledgeResourceDigest } = await import('./mfaStepUpGrant');
    const U = { ...A, kind: 'unconfirmed' as const };
    const unconfirmed = wispAcknowledgeResourceDigest({ ...base, attempts: [U, B] });
    expect(unconfirmed).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(unconfirmed).not.toBe(wispAcknowledgeResourceDigest(base));
    expect(unconfirmed).not.toBe(wispAcknowledgeResourceDigest({ ...base, attempts: [{ ...A, kind: 'did_not_hold' as const }, B] }));
    // A grant minted for the attempt shown as failed is never spent on it shown as unconfirmed.
    const binding = { ...bind('wisp_acknowledge_failures'), resourceDigest: wispAcknowledgeResourceDigest({ ...base, attempts: [A] }) };
    const id = await mintStepUpGrant(binding);
    expect(await validateStepUpGrant(id!, { ...binding, resourceDigest: wispAcknowledgeResourceDigest({ ...base, attempts: [{ ...A, kind: 'unconfirmed' }] }) })).toBe(false);
  });

  it('is never equal to another operation\'s digest', async () => {
    const { wispAcknowledgeResourceDigest, forceRebootResourceDigest } = await import('./mfaStepUpGrant');
    expect(wispAcknowledgeResourceDigest(base)).not.toBe(forceRebootResourceDigest({ deviceId: A.intentId }));
  });

  it('a grant for some attempts is never spent on others', async () => {
    const { wispAcknowledgeResourceDigest } = await import('./mfaStepUpGrant');
    const binding = { ...bind('wisp_acknowledge_failures'), resourceDigest: wispAcknowledgeResourceDigest(base) };
    const id = await mintStepUpGrant(binding);
    expect(id).toBeTruthy();
    expect(await validateStepUpGrant(id!, { ...binding, resourceDigest: wispAcknowledgeResourceDigest({ ...base, attempts: [A] }) })).toBe(false);
    expect(await consumeStepUpGrant(id!, binding)).toBe(true);
    expect(await consumeStepUpGrant(id!, binding)).toBe(false);
  });

  it('keeps the default 300 s single-use window', () => {
    expect(stepUpGrantTtlSeconds('wisp_acknowledge_failures')).toBe(300);
  });

  it('the resource schema is strict, survives the step-up body union, and mirrors the service bounds', async () => {
    const { wispAcknowledgeFailuresStepUpResource } = await import('../routes/auth/schemas');
    const { WISP_ACKNOWLEDGE_MAX_ATTEMPTS } = await import('@breeze/shared');
    // services/wisp/operationSuspension.ts: WISP_ACK_REASON_MAX_LENGTH (the DB
    // CHECK's 500) and WISP_ADVERSE_AT_PATTERN (UTC, microseconds). Restated,
    // not imported: that module pulls in the database graph.
    const WISP_ACK_REASON_MAX_LENGTH = 500;
    expect(wispAcknowledgeFailuresStepUpResource.safeParse(base).success).toBe(true);
    // Trimmed like the digest and the stored reason.
    expect(wispAcknowledgeFailuresStepUpResource.parse({ ...base, reason: '  x  ' }).reason).toBe('x');
    const refused = [
      { ...base, extra: true },
      { ...base, attempts: [] },
      { ...base, attempts: [{ ...A, extra: true }] },
      { ...base, attempts: [A, { ...A, intentId: A.intentId.toUpperCase() }] },
      { ...base, attempts: [{ ...A, adverseAt: '2026-12-01T10:00:00.123Z' }] },
      { ...base, attempts: [{ ...A, kind: 'unknown' }] },
      { ...base, attempts: [{ ...A, intentId: 'not-a-uuid' }] },
      { ...base, attempts: Array.from({ length: WISP_ACKNOWLEDGE_MAX_ATTEMPTS + 1 }, (_, i) => ({ ...A, intentId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` })) },
      { ...base, reason: '   ' },
      { ...base, reason: 'r'.repeat(WISP_ACK_REASON_MAX_LENGTH + 1) },
      { ...base, opKey: '' },
      { ...base, opKey: 'k'.repeat(201) },
    ];
    for (const resource of refused) expect(wispAcknowledgeFailuresStepUpResource.safeParse(resource).success).toBe(false);
    expect(wispAcknowledgeFailuresStepUpResource.safeParse({ ...base, reason: 'r'.repeat(WISP_ACK_REASON_MAX_LENGTH) }).success).toBe(true);
    // Counted in code points, as the POST body and the DB CHECK (char_length) count it:
    // 251 emoji (502 UTF-16 units) fit; 501 do not.
    expect(wispAcknowledgeFailuresStepUpResource.safeParse({ ...base, reason: '\u{1F600}'.repeat(251) }).success).toBe(true);
    expect(wispAcknowledgeFailuresStepUpResource.safeParse({ ...base, reason: `  ${'\u{1F600}'.repeat(WISP_ACK_REASON_MAX_LENGTH)}  ` }).success).toBe(true);
    expect(wispAcknowledgeFailuresStepUpResource.safeParse({ ...base, reason: '\u{1F600}'.repeat(WISP_ACK_REASON_MAX_LENGTH + 1) }).success).toBe(false);

    const parsed = mfaStepUpSchema.parse({ method: 'totp', code: '123456', operation: 'wisp_acknowledge_failures', resource: base });
    expect(parsed.operation).toBe('wisp_acknowledge_failures');
    expect(parsed.resource).toEqual(base);
  });
});
