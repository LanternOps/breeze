import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import type { RequestDevice } from '../../services/assistRequests/access';
import { beat, claimPendingCommandsForDeviceMock, heartbeatSavepointDepth, resetSelects, setupHeartbeatHarness } from './heartbeatTestHarness';
import { captureException } from '../../services/sentry';

const lookup = vi.hoisted(() => vi.fn<(
  device: RequestDevice,
) => Promise<Array<{ ownerKey: string; revision: string }>>>());
vi.mock('../../services/assistRequests/revisions', () => ({ deviceAssistRevisions: lookup }));

const securityCapabilities = { assistPrincipalProtocolVersion: 1, assistRevisionsProtocolVersion: 1 };
const stamp = new Date('2026-12-04T12:00:00Z');
const partnerId = '11111111-1111-4111-8111-111111111111';
const binding = { id: 'device-1', orgId: 'org-1', agentId: 'agent-1', ownershipEpoch: 7 };
const ownerKey = 'test-owner-personal';
const revision = 'a'.repeat(32);
const subject = 'Private marker subject';
const requestId = '10fbf105-d934-470d-aeac-19d2311e8697';

describe('Assist revisions on the agent heartbeat', () => {
  beforeEach(() => {
    setupHeartbeatHarness();
    resetSelects({ ...binding, assistIdentityEnforcedAt: stamp });
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'canary');
    vi.stubEnv('ASSIST_REQUESTS_PARTNER_IDS', partnerId);
    lookup.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('serializes only owner keys and revisions from one scoped lookup in a savepoint', async () => {
    let depth = 0;
    lookup.mockImplementationOnce(async () => {
      depth = heartbeatSavepointDepth();
      return [{ ownerKey, revision, subject, requestId, count: 2 }];
    });
    const response = await beat({ securityCapabilities }, { partnerId });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body).assistRevisions).toEqual([{ ownerKey, revision }]);
    expect(body).not.toContain(subject);
    expect(body).not.toContain(requestId);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining(binding));
    expect(depth).toBe(1);
  });

  it('the response omits assistRevisions when the current scope has no requests', async () => {
    const response = await beat({ securityCapabilities }, { partnerId });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('assistRevisions');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each([
    { scenario: 'unenforced device', enforced: false, listed: true, version: 1 },
    { scenario: 'partner outside the rollout', enforced: true, listed: false, version: 1 },
    { scenario: 'agent omitting the capability', enforced: true, listed: true, version: undefined },
    { scenario: 'unknown protocol revision', enforced: true, listed: true, version: 2 },
  ])('omits assistRevisions and skips the lookup for $scenario', async ({ enforced, listed, version }) => {
    resetSelects({ ...binding, assistIdentityEnforcedAt: enforced ? stamp : null });
    const response = await beat({
      securityCapabilities: { ...securityCapabilities, assistRevisionsProtocolVersion: version },
    }, { partnerId: listed ? partnerId : '22222222-2222-4222-8222-222222222222' });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('assistRevisions');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('reserves the revision lookup for an identified partner even in a global rollout', async () => {
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
    const response = await beat({ securityCapabilities }, { partnerId: null });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('assistRevisions');
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    { role: 'watchdog', isPreAssignment: false },
    { role: 'agent', isPreAssignment: true },
  ])('keeps the $role heartbeat with isPreAssignment=$isPreAssignment on its dedicated response path', async ({ role, isPreAssignment }) => {
    const response = await beat({ role, securityCapabilities }, { role, partnerId, isPreAssignment });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(claimPendingCommandsForDeviceMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: binding.id }),
      10, role, isPreAssignment ? expect.any(Array) : undefined);
    if (isPreAssignment) expect(body).toHaveProperty('parked', true);
    expect(body).not.toHaveProperty('assistRevisions');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('completes the heartbeat and reports a revision lookup failure with structural diagnostics', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cause = Object.assign(new Error(ownerKey), { code: '42P01' });
    const error = Object.assign(new Error(ownerKey, { cause }), { name: 'DrizzleQueryError' });
    lookup.mockRejectedValueOnce(error);
    const response = await beat({ securityCapabilities }, { partnerId });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('assistRevisions');
    expect(lookup).toHaveBeenCalledTimes(1);

    const warnings = warning.mock.calls.filter(([message]) => String(message).includes('Assist revisions'));
    expect(warnings).toEqual([[expect.any(String), { deviceId: binding.id, code: '42P01', name: 'DrizzleQueryError' }]]);
    const captures = vi.mocked(captureException).mock.calls.filter(([, , tags]) => tags?.phase === 'assist_revisions');
    expect(captures).toEqual([[expect.any(Error), undefined, { deviceId: binding.id, phase: 'assist_revisions' }]]);
    // Include Error.message, the stack, and nested causes in the privacy assertion.
    expect(inspect([warning.mock.calls, vi.mocked(captureException).mock.calls], { depth: null })).not.toContain(ownerKey);
  });
});
