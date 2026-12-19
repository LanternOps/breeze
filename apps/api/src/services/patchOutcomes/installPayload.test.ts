import { describe, expect, it, vi, beforeEach } from 'vitest';

const { supportsMock } = vi.hoisted(() => ({ supportsMock: vi.fn() }));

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

  it('never refuses in this wave, whatever the hold inputs say', async () => {
    const decision = await buildInstallPatchesPayload({
      orgId: ORG, agentVersion: null, refs: [winget], base: {},
      followAutomaticHolds: false,
      confirmedHeld: [{ patchId: 'p-winget', version: '6.4.1.1234' }],
    });
    expect(decision.ok).toBe(true);
  });
});
