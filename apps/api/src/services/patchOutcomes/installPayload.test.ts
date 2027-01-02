import { describe, expect, it, vi, beforeEach } from 'vitest';

const { supportsMock, loadHeldMock } = vi.hoisted(() => ({ supportsMock: vi.fn(), loadHeldMock: vi.fn() }));

vi.mock('../patchHolds/resolver', async () => {
  const match = await vi.importActual<typeof import('../patchHolds/match')>('../patchHolds/match');
  return { ...match, loadHeldVersions: (...args: unknown[]) => loadHeldMock(...args) };
});

vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    agentSupportsPatchOutcomes: (v: string | null | undefined) => supportsMock(v),
  };
});

import { buildInstallPatchesPayload, type InstallPatchRefInput } from './installPayload';

const ORG = '11111111-1111-4111-8111-111111111111';

const winget: InstallPatchRefInput = {
  patchId: 'p-winget',
  source: 'third_party',
  externalId: 'winget:Zoom.Zoom',
  title: 'Zoom',
  expectedVersion: '6.4.1.1234',
};
const microsoft: InstallPatchRefInput = {
  patchId: 'p-ms',
  source: 'microsoft',
  externalId: 'KB5034441',
  title: 'Cumulative update',
  packageId: null,
  expectedVersion: '10.0.1',
};

describe('buildInstallPatchesPayload', () => {
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@breeze/shared')>('@breeze/shared');
    supportsMock.mockReset();
    // Default: the real gate, i.e. the shipped PATCH_OUTCOME_MIN_AGENT_VERSION placeholder.
    supportsMock.mockImplementation((v) => actual.agentSupportsPatchOutcomes(v));
    loadHeldMock.mockReset();
    loadHeldMock.mockResolvedValue(new Map());
  });

  it('with the shipped minimum version, adds expectedVersion and restoreOnMissing and no outcomeVerification', async () => {
    const decision = await buildInstallPatchesPayload({
      orgId: ORG,
      agentVersion: '0.133.0',
      refs: [winget],
      base: { patchJobId: 'job-1', patchIds: ['p-winget'] },
    });
    expect(decision).toEqual({
      ok: true,
      payload: {
        patchJobId: 'job-1',
        patchIds: ['p-winget'],
        patches: [{
          id: 'p-winget',
          source: 'third_party',
          externalId: 'winget:Zoom.Zoom',
          title: 'Zoom',
          // No packageId key: the caller sent none, and the helper never creates one.
          expectedVersion: '6.4.1.1234',
          restoreOnMissing: true,
        }],
      },
    });
  });

  it('adds outcomeVerification: 1 when the agent supports outcomes', async () => {
    supportsMock.mockReturnValue(true);
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: '1.0.0', refs: [winget], base: { patchIds: ['p-winget'] },
    });
    expect(decision.ok && decision.payload.outcomeVerification).toBe(1);
    expect(supportsMock).toHaveBeenCalledWith('1.0.0');
  });

  it('passes a non-winget ref through untouched, keeping its packageId and category', async () => {
    supportsMock.mockReturnValue(true);
    const choco: InstallPatchRefInput = {
      patchId: 'p-choco', source: 'third_party', externalId: 'chocolatey:googlechrome',
      title: 'Chrome', packageId: 'chocolatey:googlechrome', category: 'application', expectedVersion: '1.2.3',
    };
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: '1.0.0', refs: [microsoft, choco], base: {},
    });
    expect(decision.ok && decision.payload.patches).toEqual([
      { id: 'p-ms', source: 'microsoft', externalId: 'KB5034441', title: 'Cumulative update', packageId: null },
      { id: 'p-choco', source: 'third_party', externalId: 'chocolatey:googlechrome', title: 'Chrome',
        packageId: 'chocolatey:googlechrome', category: 'application' },
    ]);
  });

  it('passes a winget ref\'s identity through byte for byte: reported packageId, null, or none', async () => {
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: null,
      refs: [
        { ...winget, patchId: 'a', packageId: 'winget:Zoom.Zoom', category: null },
        { ...winget, patchId: 'b', packageId: null },
        { ...winget, patchId: 'c', externalId: 'winget:zoom.ZOOM', packageId: 'winget:Other.Id' },
      ],
      base: {},
    });
    expect(decision.ok && decision.payload.patches).toEqual([
      { id: 'a', source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom',
        packageId: 'winget:Zoom.Zoom', category: null, expectedVersion: '6.4.1.1234', restoreOnMissing: true },
      { id: 'b', source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom',
        packageId: null, expectedVersion: '6.4.1.1234', restoreOnMissing: true },
      { id: 'c', source: 'third_party', externalId: 'winget:zoom.ZOOM', title: 'Zoom',
        packageId: 'winget:Other.Id', expectedVersion: '6.4.1.1234', restoreOnMissing: true },
    ]);
  });

  it('omits expectedVersion when the server has none or it is not a valid version', async () => {
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: null,
      refs: [
        { ...winget, patchId: 'a', expectedVersion: null },
        { ...winget, patchId: 'b', expectedVersion: 'x'.repeat(4096) },
        { ...winget, patchId: 'c', expectedVersion: '1.0 beta' },
      ],
      base: {},
    });
    const patches = (decision.ok ? decision.payload.patches : []) as Array<Record<string, unknown>>;
    expect(patches).toHaveLength(3);
    for (const p of patches) {
      expect(p).not.toHaveProperty('expectedVersion');
      expect(p).not.toHaveProperty('packageId');
      expect(p.restoreOnMissing).toBe(true);
    }
  });

  it('treats a winget external id with an invalid package id as not verifiable', async () => {
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: null,
      refs: [{ ...winget, externalId: 'winget:bad id with spaces' }],
      base: {},
    });
    expect(decision.ok && decision.payload.patches).toEqual([
      { id: 'p-winget', source: 'third_party', externalId: 'winget:bad id with spaces', title: 'Zoom' },
    ]);
  });

  it('honours restoreOnMissing: false', async () => {
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: null, refs: [winget], base: {}, restoreOnMissing: false,
    });
    expect(decision.ok && (decision.payload.patches as Array<Record<string, unknown>>)[0]!.restoreOnMissing).toBe(false);
  });

  it('keeps every base key, including patchJobId and restorePoint', async () => {
    const restorePoint = { requestId: 'r-1', mode: 'best_effort' };
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: null, refs: [winget],
      base: { patchJobId: 'job-9', patchIds: ['p-winget'], restorePoint, evaluationRingId: 'ring-1' },
    });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.payload.patchJobId).toBe('job-9');
    expect(decision.payload.restorePoint).toBe(restorePoint);
    expect(decision.payload.evaluationRingId).toBe('ring-1');
    expect(decision.payload.patchIds).toEqual(['p-winget']);
  });

  it('reads no holds when no ref is a winget package', async () => {
    await buildInstallPatchesPayload({ orgId: ORG, agentVersion: null, refs: [microsoft], base: {} });
    expect(loadHeldMock).not.toHaveBeenCalled();
  });
});

describe('buildInstallPatchesPayload: version holds (#14133)', () => {
  const NEW_AGENT = '9.9.9';
  const OLD_AGENT = '0.1.0';
  const EXPIRES = new Date('2027-01-10T00:00:00.000Z');

  function holds(...versions: Array<[string, Date | null, ('partner_auto' | 'partner_manual')?]>) {
    return new Map([['winget:zoom.zoom', versions.map(([version, expiresAt, origin]) => ({
      provider: 'winget' as const,
      packageId: 'Zoom.Zoom',
      version,
      origin: origin ?? 'partner_manual',
      reasonCode: origin === 'partner_auto' ? 'removes_app' as const : 'manual' as const,
      expiresAt,
    }))]]);
  }

  beforeEach(() => {
    supportsMock.mockImplementation((v) => v === NEW_AGENT);
  });

  it('refuses a ref whose expected version is held, naming the package, version, reason and expiry', async () => {
    loadHeldMock.mockResolvedValue(holds(['6.4.1.1234', EXPIRES, 'partner_auto']));
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: NEW_AGENT, refs: [winget, microsoft], base: {},
    });
    expect(decision).toEqual({
      ok: false,
      refused: [{
        patchId: 'p-winget', reason: 'held_version', packageId: 'Zoom.Zoom', version: '6.4.1.1234',
        reasonCode: 'removes_app', origin: 'auto', expiresAt: EXPIRES.toISOString(),
      }],
    });
    expect(loadHeldMock).toHaveBeenCalledWith(ORG, [{ provider: 'winget', packageId: 'Zoom.Zoom' }], { includeAutomatic: true });
  });

  it('attaches every held version of the package when the expected version is not held', async () => {
    loadHeldMock.mockResolvedValue(holds(['6.4.2', null], ['6.5.0', EXPIRES]));
    const decision = await buildInstallPatchesPayload({ orgId: ORG, agentVersion: NEW_AGENT, refs: [winget], base: {} });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    const [ref] = decision.payload.patches as Array<Record<string, unknown>>;
    expect(ref!.heldVersions).toEqual(['6.4.2', '6.5.0']);
    expect(decision.payload.confirmedHeld).toBeUndefined();
  });

  it('old agent is not sent a held package', async () => {
    loadHeldMock.mockResolvedValue(holds(['6.4.2', null]));
    const decision = await buildInstallPatchesPayload({ orgId: ORG, agentVersion: OLD_AGENT, refs: [winget], base: {} });
    expect(decision).toEqual({
      ok: false,
      refused: [{
        patchId: 'p-winget', reason: 'agent_too_old_for_held_package', packageId: 'Zoom.Zoom', version: '6.4.1.1234',
        reasonCode: 'manual', origin: 'manual', expiresAt: null,
      }],
    });
  });

  it('with no expected version, sends the held list to a new agent and refuses an old one', async () => {
    loadHeldMock.mockResolvedValue(holds(['6.4.2', null]));
    const unknown = { ...winget, expectedVersion: null };
    const ok = await buildInstallPatchesPayload({ orgId: ORG, agentVersion: NEW_AGENT, refs: [unknown], base: {} });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect((ok.payload.patches as Array<Record<string, unknown>>)[0]!.heldVersions).toEqual(['6.4.2']);

    const old = await buildInstallPatchesPayload({ orgId: ORG, agentVersion: OLD_AGENT, refs: [unknown], base: {} });
    expect(old.ok).toBe(false);
    if (!old.ok) expect(old.refused[0]).toMatchObject({ reason: 'agent_too_old_for_held_package', version: null });
  });

  it('a confirmed version is installed: omitted from heldVersions and recorded as confirmedHeld', async () => {
    loadHeldMock.mockResolvedValue(holds(['6.4.1.1234', null], ['6.5.0', null]));
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: NEW_AGENT, refs: [winget], base: {},
      confirmedHeld: [{ patchId: 'p-winget', version: ' 6.4.1.1234 ' }],
    });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect((decision.payload.patches as Array<Record<string, unknown>>)[0]!.heldVersions).toEqual(['6.5.0']);
    expect(decision.payload.confirmedHeld).toEqual([{ patchId: 'p-winget', version: '6.4.1.1234' }]);
  });

  it('a confirmation for another patch does not lift the hold', async () => {
    loadHeldMock.mockResolvedValue(holds(['6.4.1.1234', null]));
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: NEW_AGENT, refs: [winget], base: {},
      confirmedHeld: [{ patchId: 'p-other', version: '6.4.1.1234' }],
    });
    expect(decision.ok).toBe(false);
  });

  it('an old agent may install a confirmed version when no other version is held', async () => {
    loadHeldMock.mockResolvedValue(holds(['6.4.1.1234', null]));
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: OLD_AGENT, refs: [winget], base: {},
      confirmedHeld: [{ patchId: 'p-winget', version: '6.4.1.1234' }],
    });
    expect(decision.ok).toBe(true);
    if (decision.ok) expect((decision.payload.patches as Array<Record<string, unknown>>)[0]!.heldVersions).toBeUndefined();
  });

  it('followAutomaticHolds: false asks the resolver for manual holds only', async () => {
    await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: NEW_AGENT, refs: [winget], base: {}, followAutomaticHolds: false,
    });
    expect(loadHeldMock).toHaveBeenCalledWith(ORG, [{ provider: 'winget', packageId: 'Zoom.Zoom' }], { includeAutomatic: false });
  });

  it('records automatic holds switched off on the payload (for delivery), only for a winget install', async () => {
    const off = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: NEW_AGENT, refs: [winget], base: {}, followAutomaticHolds: false,
    });
    expect(off.ok && off.payload.followAutomaticHolds).toBe(false);
    const on = await buildInstallPatchesPayload({ orgId: ORG, agentVersion: NEW_AGENT, refs: [winget], base: {} });
    expect(on.ok && 'followAutomaticHolds' in on.payload).toBe(false);
    const ms = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: NEW_AGENT, refs: [microsoft], base: {}, followAutomaticHolds: false,
    });
    expect(ms.ok && 'followAutomaticHolds' in ms.payload).toBe(false);
  });

  it('never rewrites a ref identity when it attaches held versions', async () => {
    loadHeldMock.mockResolvedValue(holds(['6.5.0', null]));
    const reported = { ...winget, packageId: 'winget:Zoom.Zoom' };
    const decision = await buildInstallPatchesPayload({ orgId: ORG, agentVersion: NEW_AGENT, refs: [reported], base: {} });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect((decision.payload.patches as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: 'p-winget', source: 'third_party', externalId: 'winget:Zoom.Zoom', packageId: 'winget:Zoom.Zoom',
    });
  });

  it('a resolver failure throws rather than sending an unchecked install', async () => {
    loadHeldMock.mockRejectedValue(new Error('db down'));
    await expect(buildInstallPatchesPayload({ orgId: ORG, agentVersion: NEW_AGENT, refs: [winget], base: {} }))
      .rejects.toThrow('db down');
  });
});
