import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  getCurrentDbAccessContext: vi.fn(),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbTransactionIfHeld: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('./restorePointRequest', () => ({ resolveRestorePointRequest: vi.fn() }));
vi.mock('./scriptRequesterAuthority', () => ({ devicesOutsideRequesterScriptAuthority: vi.fn() }));
vi.mock('./tenantWorkEligibility', () => ({ devicesOfTenantsRefusingCommand: vi.fn() }));
vi.mock('./devicePolicySetBatch', () => ({ loadDevicePolicySets: vi.fn() }));

import { db, getCurrentDbAccessContext, runOutsideDbContext, withDbTransactionIfHeld } from '../db';
import { loadDevicePolicySets } from './devicePolicySetBatch';
import { resolveRestorePointRequest } from './restorePointRequest';
import { prepareScriptDispatches, preparedFactsFor, StaleScriptPreparationError } from './scriptDispatchPreparation';
import { devicesOutsideRequesterScriptAuthority } from './scriptRequesterAuthority';
import { readInSystemContext } from './systemReadContext';
import { devicesOfTenantsRefusingCommand } from './tenantWorkEligibility';

const device = (id: string) => ({ id, orgId: 'org-a', siteId: 'site-1', osType: 'windows' as const });
const actor = { createdBy: 'user-1', triggeredBy: 'user-1' };
const run = { source: { kind: 'saved', script: { name: 'Cleanup' } }, ...actor } as never;
const BLOCK = { requestId: 'req-1', enabled: true } as never;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCurrentDbAccessContext).mockReturnValue(undefined);
  vi.mocked(db.select).mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ id: 'user-1' }] }) }) } as never);
  vi.mocked(devicesOfTenantsRefusingCommand).mockResolvedValue(new Set());
  vi.mocked(loadDevicePolicySets).mockResolvedValue(new Map());
  vi.mocked(devicesOutsideRequesterScriptAuthority).mockResolvedValue(new Set());
  vi.mocked(resolveRestorePointRequest).mockResolvedValue(BLOCK);
});

describe('readInSystemContext', () => {
  it('joins a held system context, in a savepoint', async () => {
    vi.mocked(getCurrentDbAccessContext).mockReturnValue({ scope: 'system' } as never);
    expect(await readInSystemContext(async () => 1)).toBe(1);
    expect(withDbTransactionIfHeld).toHaveBeenCalledTimes(1);
    expect(runOutsideDbContext).not.toHaveBeenCalled();
  });

  it.each([undefined, { scope: 'organization' }, { scope: 'partner' }])('opens its own system context from %o', async (held) => {
    vi.mocked(getCurrentDbAccessContext).mockReturnValue(held as never);
    expect(await readInSystemContext(async () => 1)).toBe(1);
    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
  });
});

describe('prepareScriptDispatches', () => {
  it('reads every fact for a device', async () => {
    const prepared = await prepareScriptDispatches(run, [device('d1')]);
    expect(prepared.get('d1')).toEqual({ ok: true, facts: {
      device: device('d1'), createdBy: 'user-1', triggeredBy: 'user-1', tenantAccepts: true, actor: { isRealUser: true, requesterOutsideAuthority: false }, restorePoint: BLOCK,
    } });
  });

  it('stops at a refusal', async () => {
    vi.mocked(devicesOfTenantsRefusingCommand).mockResolvedValueOnce(new Set(['d1']));
    vi.mocked(devicesOutsideRequesterScriptAuthority).mockResolvedValueOnce(new Set(['d2']));
    const prepared = await prepareScriptDispatches(run, [device('d1'), device('d2')]);
    expect(prepared.get('d1')).toMatchObject({ ok: true, facts: { tenantAccepts: false } });
    expect(prepared.get('d2')).toMatchObject({ ok: true, facts: { actor: { requesterOutsideAuthority: true } } });
    expect(resolveRestorePointRequest).not.toHaveBeenCalled();
  });

  it('reads many devices together', async () => {
    const devices = [device('d1'), { ...device('d2'), osType: 'linux' as const }, { ...device('d3'), orgId: 'org-b' }];
    const policySet = {} as never;
    vi.mocked(loadDevicePolicySets).mockResolvedValueOnce(new Map([['d3', policySet]]));
    const prepared = await prepareScriptDispatches(run, devices);
    expect([...prepared.values()].every((p) => p.ok)).toBe(true);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(devicesOfTenantsRefusingCommand).toHaveBeenCalledTimes(1);
    expect(vi.mocked(loadDevicePolicySets).mock.calls).toEqual([[['d1', 'd3'], ['system_protection']]]);
    expect(vi.mocked(resolveRestorePointRequest).mock.calls[2]![1]!.policySet).toBe(policySet);
    expect(vi.mocked(devicesOutsideRequesterScriptAuthority).mock.calls).toEqual([[db, 'user-1', devices]]);
  });

  it('keeps a failed read to its own device, and dispatch rethrows it', async () => {
    const failure = new Error('db down');
    vi.mocked(resolveRestorePointRequest).mockImplementation(async ({ deviceId }) => { if (deviceId === 'd1') throw failure; return BLOCK; });
    const prepared = await prepareScriptDispatches(run, [device('d1'), device('d2')]);
    expect(() => preparedFactsFor(prepared.get('d1')!, device('d1'), actor)).toThrow(failure);
    expect(preparedFactsFor(prepared.get('d2')!, device('d2'), actor)?.restorePoint).toBe(BLOCK);
  });

  it('reads a single device once when its read fails', async () => {
    const failure = new Error('db down');
    vi.mocked(devicesOfTenantsRefusingCommand).mockRejectedValue(failure);
    expect((await prepareScriptDispatches(run, [device('d1')])).get('d1')).toEqual({ ok: false, error: failure });
    expect(devicesOfTenantsRefusingCommand).toHaveBeenCalledTimes(1);
  });

  it.each([{ id: 'other' }, { orgId: 'org-b' }, { siteId: 'site-2' }, { osType: 'linux' as const }])(
    'refuses facts read for something else: %o', async (changed) => {
      const prepared = await prepareScriptDispatches(run, [device('d1')]);
      expect(() => preparedFactsFor(prepared.get('d1')!, { ...device('d1'), ...changed }, actor)).toThrow(StaleScriptPreparationError);
    });

  it.each([
    { createdBy: 'user-2' }, { triggeredBy: 'user-2' }, { createdBy: null }, { triggeredBy: undefined },
  ])('refuses facts read for another actor, and not as a stale device: %o', async (changed) => {
    const prepared = await prepareScriptDispatches(run, [device('d1')]);
    // Also when the device changed: a flow run must not retry this.
    for (const target of [device('d1'), { ...device('d1'), siteId: 'site-2' }]) {
      let thrown: unknown;
      try { preparedFactsFor(prepared.get('d1')!, target, { ...actor, ...changed }); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(StaleScriptPreparationError);
      expect((thrown as Error).message).toMatch(/another actor/);
    }
  });

  it('takes a missing actor id and a null one as the same', async () => {
    const source = { kind: 'saved', script: { name: 'Cleanup' } } as never;
    const absent = await prepareScriptDispatches({ source }, [device('d1')]);
    const nulls = await prepareScriptDispatches({ source, createdBy: null, triggeredBy: null }, [device('d1')]);
    expect(preparedFactsFor(absent.get('d1')!, device('d1'), { createdBy: null, triggeredBy: null })).not.toBeNull();
    expect(preparedFactsFor(nulls.get('d1')!, device('d1'), {})).not.toBeNull();
  });

  it.each([undefined, { scope: 'system' }])('lets dispatch read for itself in %o', (held) => {
    vi.mocked(getCurrentDbAccessContext).mockReturnValue(held as never);
    expect(preparedFactsFor(undefined, device('d1'), actor)).toBeNull();
  });

  it.each(['organization', 'partner'])('refuses an unprepared dispatch in a held %s context', (scope) => {
    vi.mocked(getCurrentDbAccessContext).mockReturnValue({ scope } as never);
    expect(() => preparedFactsFor(undefined, device('d1'), actor)).toThrow(/needs a preparation/);
  });
});
