import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolveMock, ringMock, registerMock, contextMock, auditMock, requesterMock, loadHeldMock } = vi.hoisted(() => ({
  loadHeldMock: vi.fn(),
  resolveMock: vi.fn(),
  ringMock: vi.fn(),
  registerMock: vi.fn(),
  contextMock: vi.fn(),
  auditMock: vi.fn(),
  requesterMock: vi.fn(),
}));

// `depth > 0` only while the resolver runs inside `withDbTransaction`.
const savepoint = vi.hoisted(() => ({ depth: 0, opened: 0 }));
vi.mock('../db', () => ({
  getCurrentDbAccessContext: () => contextMock(),
  hasDbAccessContext: () => contextMock() !== undefined,
  withDbTransaction: async (fn: () => Promise<unknown>) => {
    savepoint.opened += 1;
    savepoint.depth += 1;
    try {
      return await fn();
    } finally {
      savepoint.depth -= 1;
    }
  },
}));
vi.mock('./patchEligibility', () => ({
  resolvePatchInstallEligibility: (...a: unknown[]) => {
    resolverRanInSavepoint.push(savepoint.depth > 0);
    return resolveMock(...(a as []));
  },
  resolveDevicePatchEvaluation: (...a: unknown[]) => {
    resolverRanInSavepoint.push(savepoint.depth > 0);
    return ringMock(...(a as []));
  },
}));
const resolverRanInSavepoint: boolean[] = [];
vi.mock('./commandClaimEligibility', () => ({
  registerCommandRevalidation: (...a: unknown[]) => registerMock(...(a as [])),
  auditClaimCancels: (...a: unknown[]) => auditMock(...(a as [])),
}));
vi.mock('./scriptCommandRevalidation', () => ({
  revalidateRequesterPermission: (...a: unknown[]) => requesterMock(...(a as [])),
}));
vi.mock('./patchHolds/resolver', async () => {
  const match = await vi.importActual<typeof import('./patchHolds/match')>('./patchHolds/match');
  return { ...match, loadHeldVersions: (...a: unknown[]) => loadHeldMock(...(a as [])) };
});
vi.mock('../db/schema', () => ({
  devices: { id: 'devices.id', orgId: 'devices.org_id' },
  devicePatches: { deviceId: 'device_patches.device_id', patchId: 'device_patches.patch_id', orgId: 'device_patches.org_id', availableVersion: 'device_patches.available_version' },
  patches: { id: 'patches.id', source: 'patches.source', externalId: 'patches.external_id' },
  patchJobs: { id: 'patch_jobs.id', orgId: 'patch_jobs.org_id', patches: 'patch_jobs.patches', createdBy: 'patch_jobs.created_by' },
  organizations: { id: 'organizations.id', partnerId: 'organizations.partner_id' },
  patchApprovals: {
    partnerId: 'patch_approvals.partner_id', patchId: 'patch_approvals.patch_id', ringId: 'patch_approvals.ring_id',
    status: 'patch_approvals.status', updatedAt: 'patch_approvals.updated_at', deferUntil: 'patch_approvals.defer_until',
  },
}));

import {
  REQUESTED_PATCHES_NO_LONGER_ELIGIBLE,
  revalidateInstallPatchesForDelivery,
} from './installPatchesRevalidation';
import { PERMISSIONS } from './permissions';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P3 = '33333333-3333-4333-8333-333333333333';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const JOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DEVICE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PARTNER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

/**
 * A reader whose successive `select … limit` calls resolve to `results` in
 * order: the patch job, then (outside system scope) the job org's partner. The
 * joined read is the one of the decisions, by default none.
 */
function reader(job: unknown[], org: unknown[] = [{ partnerId: PARTNER }], decisions: unknown[] = [NO_DECISION]) {
  const queue = [job, org];
  const limit = vi.fn(async () => queue.shift() ?? []);
  const leftJoin = vi.fn(() => ({ where: async () => decisions }));
  const select = vi.fn(() => ({ from: () => ({ where: () => ({ limit }), leftJoin }) }));
  return { reader: { select } as never, select, decisionReads: leftJoin };
}
/** The partner's row when it decided nothing about the command's patches. */
const NO_DECISION = { partnerId: PARTNER, patchId: null, status: null, ringId: null, updatedAt: null, deferUntil: null };

function row(payload: unknown) {
  return { id: 'cmd-1', type: 'install_patches', deviceId: DEVICE, payload, createdBy: null };
}

function verdict(eligible: string[], ineligible: Array<[string, string]> = []) {
  return {
    eligible: eligible.map((patchId) => ({ patchId })),
    ineligible: ineligible.map(([patchId, reason]) => ({ patchId, reason })),
    ringId: null,
    resolvedAt: new Date().toISOString(),
  };
}

function cancelled(reasons: Record<string, string>, extra: Record<string, unknown> = {}) {
  const ids = Object.keys(reasons).sort();
  return {
    cancel: REQUESTED_PATCHES_NO_LONGER_ELIGIBLE,
    recordReasonOnOwner: true,
    detail: { ineligiblePatchIds: ids, reasons, ...extra },
  };
}

describe('install_patches delivery revalidation (#12493)', () => {
  beforeEach(() => {
    resolveMock.mockReset();
    resolverRanInSavepoint.length = 0;
    savepoint.opened = 0;
    // The agent heartbeat's context: org-scoped, partner axis = the device org's partner.
    contextMock.mockReturnValue({ scope: 'organization', currentPartnerId: PARTNER });
    requesterMock.mockReset();
    requesterMock.mockResolvedValue(null);
    loadHeldMock.mockReset();
    loadHeldMock.mockResolvedValue(new Map());
  });

  it('registers itself for install_patches at module load', () => {
    expect(registerMock).toHaveBeenCalledWith('install_patches', revalidateInstallPatchesForDelivery);
  });

  describe('the requester still holds devices:execute for the device', () => {
    const USER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    it('every claim cancel of install_patches is audited', () => {
      expect(auditMock).toHaveBeenCalledWith(['install_patches']);
    });

    it('a job-backed install is re-checked against the job creator and cancelled when they no longer qualify', async () => {
      requesterMock.mockResolvedValueOnce('scope_changed');
      const { reader: r } = reader([{ orgId: ORG, patches: { ringId: 'r1' }, createdBy: USER }]);
      const result = await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1] }));
      expect(result).toEqual({ cancel: 'scope_changed', detail: {}, recordReasonOnOwner: true });
      expect(requesterMock).toHaveBeenCalledTimes(1);
      const [readerArg, checked, permission] = requesterMock.mock.calls[0]!;
      expect(readerArg).toBe(r);
      expect(checked).toMatchObject({ id: 'cmd-1', deviceId: DEVICE, createdBy: USER });
      expect(permission).toBe(PERMISSIONS.DEVICES_EXECUTE);
      expect(resolveMock).not.toHaveBeenCalled();
    });

    it('a listed job whose creator lost access is cancelled before eligibility is judged', async () => {
      requesterMock.mockResolvedValueOnce('scope_changed');
      const { reader: r } = reader([{ orgId: ORG, patches: { patchIds: [P1] }, createdBy: USER }]);
      const result = await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1] }));
      expect(result).toMatchObject({ cancel: 'scope_changed' });
      expect(resolveMock).not.toHaveBeenCalled();
    });

    it('a job-backed install whose creator still qualifies goes on to the eligibility check', async () => {
      resolveMock.mockResolvedValue(verdict([P1]));
      const { reader: r } = reader([{ orgId: ORG, patches: { patchIds: [P1] }, createdBy: USER }]);
      expect(await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1] }))).toBeNull();
      expect(requesterMock).toHaveBeenCalledTimes(1);
      expect(resolveMock).toHaveBeenCalledTimes(1);
    });

    it('a job with no creator (scheduled by a configuration policy) is not re-checked for a requester', async () => {
      const { reader: r } = reader([{ orgId: ORG, patches: { ringId: 'r1' }, createdBy: null }]);
      expect(await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1] }))).toBeNull();
      expect(requesterMock).not.toHaveBeenCalled();
    });

    it('an install the row itself names a requester for (device Patches tab) is re-checked against that user', async () => {
      requesterMock.mockResolvedValueOnce('scope_changed');
      const { reader: r, select } = reader([]);
      const direct = { ...row({ patchIds: [P1] }), createdBy: USER };
      expect(await revalidateInstallPatchesForDelivery(r, direct)).toBe('scope_changed');
      expect(requesterMock.mock.calls[0]?.[1]).toMatchObject({ createdBy: USER });
      expect(requesterMock.mock.calls[0]?.[2]).toBe(PERMISSIONS.DEVICES_EXECUTE);
      // No job to read.
      expect(select).not.toHaveBeenCalled();
    });

    it('a direct install whose requester still qualifies is delivered', async () => {
      const { reader: r } = reader([]);
      expect(await revalidateInstallPatchesForDelivery(r, { ...row({ patchIds: [P1] }), createdBy: USER })).toBeNull();
      expect(requesterMock).toHaveBeenCalledTimes(1);
    });

    it('a fault re-checking the requester propagates (held by the caller), never delivered', async () => {
      requesterMock.mockRejectedValueOnce(new Error('connection reset'));
      const { reader: r } = reader([{ orgId: ORG, patches: { ringId: 'r1' }, createdBy: USER }]);
      await expect(revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1] }))).rejects.toThrow('connection reset');
    });
  });

  it('an install with no patchJobId (a technician\'s install, vulnerability remediation) is not judged for eligibility', async () => {
    const { reader: r, select } = reader([]);
    expect(await revalidateInstallPatchesForDelivery(r, row({ patchIds: [P1] }))).toBeNull();
    expect(await revalidateInstallPatchesForDelivery(r, row(null))).toBeNull();
    // Only the version-hold check's patch-key read (#14133), which finds no winget package here.
    expect(select).toHaveBeenCalledTimes(1);
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('a patchJobId that is not a uuid is held, not looked up and not delivered', async () => {
    for (const bad of ['', '  ', 'job-1', 42]) {
      const { reader: r, select } = reader([]);
      await expect(revalidateInstallPatchesForDelivery(r, row({ patchJobId: bad, patchIds: [P1] }))).rejects.toThrow(
        /not a uuid/,
      );
      expect(select).not.toHaveBeenCalled();
    }
  });

  describe('a job without patches.patchIds (scheduled / ring / config-policy) is judged for manual decisions only', () => {
    const RING = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const OTHER_RING = '99999999-9999-4999-8999-999999999999';
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
    const decision = (patchId: string, status: string, over: Record<string, unknown> = {}) =>
      ({ partnerId: PARTNER, patchId, status, ringId: null, updatedAt: at(5), deferUntil: null, ...over });
    const PAYLOAD = { patchJobId: JOB, patchIds: [P1, P2], patches: [{ id: P1, title: 'One' }, { id: P2, title: 'Two' }] };
    const judge = (decisions: unknown[], payload: Record<string, unknown> = PAYLOAD) => {
      const read = reader([{ orgId: ORG, patches: { ringId: 'r1' } }], undefined, decisions);
      return { ...read, result: revalidateInstallPatchesForDelivery(read.reader, row(payload)) };
    };
    const without = (reasons: Record<string, string>) => ({
      narrowedPayload: { patchJobId: JOB, patchIds: [P2], patches: [{ id: P2, title: 'Two' }], leftOutByDecision: reasons },
    });
    beforeEach(() => {
      ringMock.mockReset();
      ringMock.mockResolvedValue({ config: { ringId: RING } });
    });

    it('with no decision it is delivered whole, after one read and without the ring', async () => {
      const { result, decisionReads } = judge([NO_DECISION]);
      expect(await result).toBeNull();
      expect(decisionReads).toHaveBeenCalledTimes(1);
      expect(ringMock).not.toHaveBeenCalled();
      expect(resolveMock).not.toHaveBeenCalled();
    });

    it('a command that names no patch id reads no decisions', async () => {
      const { result, decisionReads } = judge([decision(P1, 'rejected')], { patchJobId: JOB, patchIds: [] });
      expect(await result).toBeNull();
      expect(decisionReads).not.toHaveBeenCalled();
    });

    it.each([
      ['declined for all rings', decision(P1, 'rejected'), 'declined'],
      ["declined for the device's ring", decision(P1, 'rejected', { ringId: RING }), 'declined'],
      ['deferred with a date to come', decision(P1, 'deferred', { deferUntil: inDays(2) }), 'deferred_by_decision'],
      ['deferred without a date', decision(P1, 'deferred'), 'deferred_by_decision'],
    ])('a patch %s is left out and the other one is delivered', async (_name, row1, reason) => {
      expect(await judge([row1]).result).toEqual(without({ [P1]: reason }));
    });

    it.each([
      ['a deferral that is over', [decision(P1, 'deferred', { deferUntil: inDays(-1) })]],
      ["another ring's decline", [decision(P1, 'rejected', { ringId: OTHER_RING })]],
      ['an approval newer than the decline', [decision(P1, 'rejected', { updatedAt: at(9) }), decision(P1, 'approved', { ringId: RING })]],
    ])('%s leaves nothing out', async (_name, decisions) => {
      expect(await judge(decisions).result).toBeNull();
    });

    it('the ring is resolved in a savepoint, and only when a decision of a ring is among them', async () => {
      await judge([decision(P1, 'rejected')]).result;
      expect(ringMock).not.toHaveBeenCalled();
      await judge([decision(P1, 'rejected', { ringId: RING })]).result;
      expect(ringMock).toHaveBeenCalledWith(DEVICE);
      expect(resolverRanInSavepoint).toEqual([true]);
    });

    it('with every patch left out it is cancelled, with the reasons', async () => {
      expect(await judge([decision(P1, 'rejected'), decision(P2, 'deferred')]).result).toEqual({
        cancel: 'all_patches_left_out_by_decision',
        recordReasonOnOwner: true,
        detail: { ineligiblePatchIds: [P1, P2], reasons: { [P1]: 'declined', [P2]: 'deferred_by_decision' } },
        narrowedPayload: {
          patchJobId: JOB, patchIds: [], patches: [], leftOutByDecision: { [P1]: 'declined', [P2]: 'deferred_by_decision' },
        },
      });
    });

    it('a context that cannot see the partner\'s decisions holds the command, also when none came back', async () => {
      contextMock.mockReturnValue({ scope: 'organization', currentPartnerId: null });
      await expect(judge([NO_DECISION]).result).rejects.toThrow(/cannot read the device partner's patch decisions/);
      contextMock.mockReturnValue(undefined);
      await expect(judge([NO_DECISION]).result).rejects.toThrow(/no DB context/);
      contextMock.mockReturnValue({ scope: 'system' });
      await expect(judge([]).result).rejects.toThrow(/cannot read the device partner's patch decisions/);
      expect(await judge([NO_DECISION]).result).toBeNull();
    });

    it('a fault resolving the ring propagates (held by the caller)', async () => {
      ringMock.mockRejectedValueOnce(new Error('connection reset'));
      await expect(judge([decision(P1, 'rejected', { ringId: RING })]).result).rejects.toThrow('connection reset');
    });
  });

  it('a job whose patches snapshot is not an object is held, not read as "no list"', async () => {
    for (const patches of [null, [P1], 'x']) {
      const { reader: r } = reader([{ orgId: ORG, patches }]);
      await expect(revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1] }))).rejects.toThrow(
        /malformed patches snapshot/,
      );
    }
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('a patchJobId whose job cannot be read throws, so the claim holds the row (fail closed)', async () => {
    const { reader: r } = reader([]);
    await expect(revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1] }))).rejects.toThrow(
      /patch job .* is not readable/,
    );
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('every delivered patch still eligible → delivered; judged under the job org for exactly the delivered ids', async () => {
    resolveMock.mockResolvedValue(verdict([P1, P2]));
    const { reader: r } = reader([{ orgId: ORG, patches: { patchIds: [P1, P2] } }]);

    expect(await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P2, P1] }))).toBeNull();
    expect(resolveMock).toHaveBeenCalledWith({ deviceId: DEVICE, orgId: ORG, patchIds: [P1, P2] });
    // The resolver reads the ambient `db`, so it must get its own savepoint:
    // otherwise a SQL fault in it fails the claim's outer transaction.
    expect(savepoint.opened).toBe(1);
    expect(resolverRanInSavepoint).toEqual([true]);
  });

  it('any delivered patch no longer eligible → the whole command is cancelled, naming the dropped ids and why', async () => {
    resolveMock.mockResolvedValue(verdict([P1], [[P2, 'declined']]));
    const { reader: r } = reader([{ orgId: ORG, patches: { patchIds: [P1, P2] } }]);

    expect(await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1, P2] }))).toEqual(
      cancelled({ [P2]: 'declined' }),
    );
  });

  it('ids carried only in payload.patches are judged too', async () => {
    resolveMock.mockResolvedValue(verdict([P1], [[P2, 'blocked_by_app_rule']]));
    const { reader: r } = reader([{ orgId: ORG, patches: { patchIds: [P1, P2] } }]);

    const result = await revalidateInstallPatchesForDelivery(
      r,
      row({ patchJobId: JOB, patchIds: [P1], patches: [{ id: P1 }, { id: P2 }] }),
    );

    expect(resolveMock).toHaveBeenCalledWith({ deviceId: DEVICE, orgId: ORG, patchIds: [P1, P2] });
    expect(result).toEqual(cancelled({ [P2]: 'blocked_by_app_rule' }));
  });

  it('a delivered id the job never named is cancelled without consulting eligibility; non-uuid text never reaches the detail', async () => {
    const { reader: r } = reader([{ orgId: ORG, patches: { patchIds: [P1] } }]);

    expect(
      await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1, P3, 'some <title> text'] })),
    ).toEqual(cancelled({ [P3]: 'not_requested_by_job' }, { truncated: true }));
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('a malformed job list or an empty delivered set is refused whole', async () => {
    const malformed = reader([{ orgId: ORG, patches: { patchIds: 'not-a-list' } }]).reader;
    expect(await revalidateInstallPatchesForDelivery(malformed, row({ patchJobId: JOB, patchIds: [P1] }))).toEqual(
      cancelled({ [P1]: 'invalid_job_patch_list' }),
    );
    const listed = reader([{ orgId: ORG, patches: { patchIds: [P1] } }]).reader;
    expect(await revalidateInstallPatchesForDelivery(listed, row({ patchJobId: JOB }))).toEqual(cancelled({}));
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('the detail is capped', async () => {
    const many = Array.from({ length: 150 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    resolveMock.mockResolvedValue(verdict([]));
    const { reader: r } = reader([{ orgId: ORG, patches: { patchIds: many } }]);
    const result = (await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: many }))) as unknown as {
      detail: { ineligiblePatchIds: string[]; truncated?: boolean };
    };
    expect(result.detail.ineligiblePatchIds).toHaveLength(100);
    expect(result.detail.truncated).toBe(true);
  });

  it('a claim context without the device partner\'s axis is held, not judged on rows it cannot see', async () => {
    const contexts = [
      undefined,
      { scope: 'organization', currentPartnerId: null },
      { scope: 'organization', currentPartnerId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' },
    ];
    for (const ctx of contexts) {
      contextMock.mockReturnValue(ctx);
      const { reader: r } = reader([{ orgId: ORG, patches: { patchIds: [P1] } }]);
      await expect(revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1] }))).rejects.toThrow(
        /not judging eligibility/,
      );
    }
    // An org with no partner cannot be matched either.
    contextMock.mockReturnValue({ scope: 'organization', currentPartnerId: PARTNER });
    const orphan = reader([{ orgId: ORG, patches: { patchIds: [P1] } }], [{ partnerId: null }]).reader;
    await expect(revalidateInstallPatchesForDelivery(orphan, row({ patchJobId: JOB, patchIds: [P1] }))).rejects.toThrow(
      /not judging eligibility/,
    );
    expect(resolveMock).not.toHaveBeenCalled();

    // System scope (the push leg) is judged without the partner read.
    contextMock.mockReturnValue({ scope: 'system', currentPartnerId: null });
    resolveMock.mockResolvedValue(verdict([P1]));
    const { reader: sys, select } = reader([{ orgId: ORG, patches: { patchIds: [P1] } }]);
    expect(await revalidateInstallPatchesForDelivery(sys, row({ patchJobId: JOB, patchIds: [P1] }))).toBeNull();
    // The job read and the version-hold check's patch-key read (#14133); no partner read.
    expect(select).toHaveBeenCalledTimes(2);
  });

  it('a resolver fault propagates (held by the caller), never read as eligible', async () => {
    resolveMock.mockRejectedValue(new Error('connection reset'));
    const { reader: r } = reader([{ orgId: ORG, patches: { patchIds: [P1] } }]);
    await expect(revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1] }))).rejects.toThrow(
      'connection reset',
    );
  });
});

describe('install_patches delivery: held versions changed since queueing (#14133)', () => {
  const ZOOM = { id: P1, source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom' };
  const SEVENZIP = { id: P2, source: 'third_party', externalId: 'winget:7zip.7zip', title: '7-Zip' };

  /** Successive `select … limit` reads: here only the device's current org. */
  function deviceReader(device: unknown[] = [{ orgId: ORG }]) {
    const queue = [device];
    const limit = vi.fn(async () => queue.shift() ?? []);
    const select = vi.fn(() => ({ from: () => ({ where: () => ({ limit }) }) }));
    return { reader: { select, execute: vi.fn() } as never, select };
  }

  function held(entries: Array<[string, string]>) {
    const index = new Map<string, unknown[]>();
    for (const [packageId, version] of entries) {
      const key = `winget:${packageId.toLowerCase()}`;
      index.set(key, [...(index.get(key) ?? []), {
        provider: 'winget', packageId, version, origin: 'partner_manual', reasonCode: 'manual', expiresAt: null,
      }]);
    }
    return index;
  }

  beforeEach(() => {
    loadHeldMock.mockReset();
    loadHeldMock.mockResolvedValue(new Map());
    requesterMock.mockReset();
    requesterMock.mockResolvedValue(null);
    contextMock.mockReturnValue({ scope: 'organization', currentPartnerId: PARTNER });
  });

  it('unchanged holds → delivered, read on the claim connection with automatic holds', async () => {
    loadHeldMock.mockResolvedValue(held([['Zoom.Zoom', '6.4.1']]));
    const { reader: r } = deviceReader();
    const result = await revalidateInstallPatchesForDelivery(r, row({
      patchIds: [P1], patches: [{ ...ZOOM, heldVersions: ['6.4.1'] }],
    }));
    expect(result).toBeNull();
    expect(loadHeldMock).toHaveBeenCalledWith(ORG, [{ provider: 'winget', packageId: 'Zoom.Zoom' }], {
      includeAutomatic: true, executor: r,
    });
  });

  it('a new hold on a named package → cancelled with the package and version', async () => {
    loadHeldMock.mockResolvedValue(held([['Zoom.Zoom', '6.4.1'], ['Zoom.Zoom', '6.5.0']]));
    const { reader: r } = deviceReader();
    const result = await revalidateInstallPatchesForDelivery(r, row({
      patchIds: [P1], patches: [{ ...ZOOM, heldVersions: ['6.4.1'] }],
    }));
    expect(result).toEqual({
      cancel: 'held_versions_changed',
      recordReasonOnOwner: true,
      detail: { packages: [{ packageId: 'Zoom.Zoom', version: '6.5.0' }] },
    });
  });

  it('a hold on a package the command does not name → delivered', async () => {
    loadHeldMock.mockResolvedValue(held([['Other.Pkg', '1.0']]));
    const { reader: r } = deviceReader();
    expect(await revalidateInstallPatchesForDelivery(r, row({ patchIds: [P1], patches: [ZOOM] }))).toBeNull();
  });

  it('a version confirmed on the command is not a change', async () => {
    loadHeldMock.mockResolvedValue(held([['Zoom.Zoom', '6.4.1']]));
    const { reader: r } = deviceReader();
    expect(await revalidateInstallPatchesForDelivery(r, row({
      patchIds: [P1], patches: [ZOOM], confirmedHeld: [{ patchId: P1, version: '6.4.1' }],
    }))).toBeNull();
  });

  it('a released hold (no longer returned) → delivered: the agent just skips less', async () => {
    loadHeldMock.mockResolvedValue(new Map());
    const { reader: r } = deviceReader();
    expect(await revalidateInstallPatchesForDelivery(r, row({
      patchIds: [P1], patches: [{ ...ZOOM, heldVersions: ['6.4.1'] }],
    }))).toBeNull();
  });

  it('a jobless command is checked too, and a command queued with automatic holds off is read that way', async () => {
    loadHeldMock.mockResolvedValue(held([['7zip.7zip', '24.09']]));
    const { reader: r } = deviceReader();
    const result = await revalidateInstallPatchesForDelivery(r, row({
      patchIds: [P1, P2], patches: [ZOOM, SEVENZIP], followAutomaticHolds: false,
    }));
    expect(result).toMatchObject({ cancel: 'held_versions_changed', detail: { packages: [{ packageId: '7zip.7zip', version: '24.09' }] } });
    expect(loadHeldMock).toHaveBeenCalledWith(ORG, expect.any(Array), { includeAutomatic: false, executor: r });
  });

  it('a job-backed command is checked after the job checks pass', async () => {
    loadHeldMock.mockResolvedValue(held([['Zoom.Zoom', '6.5.0']]));
    const queue: unknown[][] = [[{ orgId: ORG, patches: { ringId: 'r1' }, createdBy: null }], [{ orgId: ORG }]];
    const limit = vi.fn(async () => queue.shift() ?? []);
    const r = {
      select: vi.fn(() => ({ from: () => ({ where: () => ({ limit }), leftJoin: () => ({ where: async () => [NO_DECISION] }) }) })),
      execute: vi.fn(),
    } as never;
    const result = await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1], patches: [ZOOM] }));
    expect(result).toMatchObject({ cancel: 'held_versions_changed' });
  });

  it('is judged on what is left after the decisions: a held version of a declined patch cancels nothing', async () => {
    loadHeldMock.mockResolvedValue(held([['Zoom.Zoom', '6.5.0']]));
    const other = { id: P2, source: 'microsoft', externalId: 'KB1', title: 'KB' };
    const { reader: r } = reader([{ orgId: ORG, patches: { ringId: 'r1' } }], undefined, [
      { ...NO_DECISION, patchId: P1, status: 'rejected', updatedAt: new Date() },
    ]);
    const result = await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1, P2], patches: [ZOOM, other] }));
    expect(result).toEqual({
      narrowedPayload: { patchJobId: JOB, patchIds: [P2], patches: [other], leftOutByDecision: { [P1]: 'declined' } },
    });
  });

  it('a hold that cancels the rest keeps the reason of the patch left out', async () => {
    loadHeldMock.mockResolvedValue(held([['Zoom.Zoom', '6.5.0']]));
    const { reader: r } = reader([{ orgId: ORG, patches: { ringId: 'r1' } }], undefined, [
      { ...NO_DECISION, patchId: P2, status: 'rejected', updatedAt: new Date() },
    ]);
    const declined = { id: P2, source: 'microsoft', externalId: 'KB1', title: 'KB' };
    expect(await revalidateInstallPatchesForDelivery(r, row({ patchJobId: JOB, patchIds: [P1, P2], patches: [ZOOM, declined] }))).toMatchObject({
      cancel: 'held_versions_changed',
      narrowedPayload: { patchIds: [P1], leftOutByDecision: { [P2]: 'declined' } },
    });
  });

  it('a command with no winget package reads nothing', async () => {
    const { reader: r, select } = deviceReader();
    expect(await revalidateInstallPatchesForDelivery(r, row({
      patchIds: [P1], patches: [{ id: P1, source: 'microsoft', externalId: 'KB1', title: 'KB' }],
    }))).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(loadHeldMock).not.toHaveBeenCalled();
  });

  it('lists at most 20 packages and says so', async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      id: `0000000${i}`.slice(-8) + '-1111-4111-8111-111111111111', source: 'third_party', externalId: `winget:Pkg.P${i}`, title: 't',
    }));
    loadHeldMock.mockResolvedValue(held(many.map((m) => [m.externalId.slice('winget:'.length), '1.0'])));
    const { reader: r } = deviceReader();
    const result = (await revalidateInstallPatchesForDelivery(r, row({ patches: many }))) as unknown as { detail: { packages: unknown[]; truncated?: boolean } };
    expect(result.detail.packages).toHaveLength(20);
    expect(result.detail.truncated).toBe(true);
  });

  /** Reads in order: the patch keys, then the device's org. `reports` is no longer read (#14602 review). */
  function bareReader(patchRows: unknown[], _reports: unknown[], device: unknown[] = [{ orgId: ORG }]) {
    const queue = [patchRows, device];
    const limit = vi.fn(async () => queue.shift() ?? []);
    const select = vi.fn(() => ({ from: () => ({ where: () => ({ limit }) }) }));
    return { reader: { select, execute: vi.fn() } as never, select };
  }

  it('a remediation install (patchIds only) is cancelled when this device is offered a held version', async () => {
    loadHeldMock.mockResolvedValue(held([['Zoom.Zoom', '6.4.1']]));
    const { reader: r } = bareReader(
      [{ id: P1, source: 'third_party', externalId: 'winget:Zoom.Zoom' }],
      [{ patchId: P1, orgId: ORG, offeredVersion: '6.4.1' }],
    );
    const result = await revalidateInstallPatchesForDelivery(r, row({ patchIds: [P1] }));
    expect(result).toEqual({
      cancel: 'held_versions_changed',
      recordReasonOnOwner: true,
      detail: { packages: [{ packageId: 'Zoom.Zoom', version: '6.4.1' }] },
    });
  });

  // Security review on #14602: a patchIds-only install takes the agent's unpinned legacy path, so
  // the device's last reported version does not decide what it installs.
  it('a remediation install is cancelled by any held version, even one the device was not offered', async () => {
    loadHeldMock.mockResolvedValue(held([['Zoom.Zoom', '6.4.1']]));
    const { reader: r } = bareReader(
      [{ id: P1, source: 'third_party', externalId: 'winget:Zoom.Zoom' }],
      [{ patchId: P1, orgId: ORG, offeredVersion: '6.4.2' }],
    );
    expect(await revalidateInstallPatchesForDelivery(r, row({ patchIds: [P1] }))).toEqual({
      cancel: 'held_versions_changed',
      recordReasonOnOwner: true,
      detail: { packages: [{ packageId: 'Zoom.Zoom', version: '6.4.1' }] },
    });
  });

  it('a remediation install of a package with no held version is delivered', async () => {
    const { reader: r } = bareReader(
      [{ id: P1, source: 'third_party', externalId: 'winget:Zoom.Zoom' }],
      [{ patchId: P1, orgId: ORG, offeredVersion: '6.4.2' }],
    );
    expect(await revalidateInstallPatchesForDelivery(r, row({ patchIds: [P1] }))).toBeNull();
  });

  it('a remediation install with no report from this device (or one stamped for another org) is held by any hold', async () => {
    loadHeldMock.mockResolvedValue(held([['Zoom.Zoom', '6.4.1']]));
    const none = bareReader([{ id: P1, source: 'third_party', externalId: 'winget:Zoom.Zoom' }], []);
    expect(await revalidateInstallPatchesForDelivery(none.reader, row({ patchIds: [P1] }))).toMatchObject({ cancel: 'held_versions_changed' });
    const foreign = bareReader(
      [{ id: P1, source: 'third_party', externalId: 'winget:Zoom.Zoom' }],
      [{ patchId: P1, orgId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', offeredVersion: '6.4.2' }],
    );
    expect(await revalidateInstallPatchesForDelivery(foreign.reader, row({ patchIds: [P1] }))).toMatchObject({ cancel: 'held_versions_changed' });
  });

  it('a resolver error throws (the claim holds the row)', async () => {
    loadHeldMock.mockRejectedValue(new Error('boom'));
    const { reader: r } = deviceReader();
    await expect(revalidateInstallPatchesForDelivery(r, row({ patchIds: [P1], patches: [ZOOM] }))).rejects.toThrow('boom');
  });

  it('a device whose org cannot be read throws rather than delivering unchecked', async () => {
    const { reader: r } = deviceReader([]);
    await expect(revalidateInstallPatchesForDelivery(r, row({ patchIds: [P1], patches: [ZOOM] }))).rejects.toThrow();
  });
});
