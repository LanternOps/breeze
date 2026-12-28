/**
 * #5593 — the AI sidebar opened from a device page sends `pageContext` but no
 * `deviceId`/`orgId`. A partner-scoped caller (`auth.orgId` null) used to fall
 * through to `accessibleOrgIds[0]`, so the session bound to an unrelated org
 * and the device's org-level settings (approval mode, M365 connection) and
 * tool-audit rows all resolved against the wrong tenant.
 *
 * Mirrors the mock harness of aiAgent.deviceTask.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const selectMock = vi.fn();
const insertMock = vi.fn();
const updateMock = vi.fn();

vi.mock('../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...args),
    insert: (...args: unknown[]) => insertMock(...args),
    update: (...args: unknown[]) => updateMock(...args),
  },
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));

vi.mock('./effectiveSettings', () => ({
  getEffectiveAiBudget: vi.fn().mockResolvedValue({ maxTurnsPerSession: 50 }),
}));

vi.mock('../db/schema', () => ({
  aiSessions: { id: 'aiSessions.id', orgId: 'aiSessions.orgId' },
  aiMessages: { sessionId: 'aiMessages.sessionId', createdAt: 'aiMessages.createdAt' },
  aiToolExecutions: {
    id: 'aiToolExecutions.id',
    sessionId: 'aiToolExecutions.sessionId',
    status: 'aiToolExecutions.status',
  },
  delegantM365Connections: {
    id: 'delegantM365Connections.id',
    orgId: 'delegantM365Connections.orgId',
    status: 'delegantM365Connections.status',
  },
  devices: { id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId' },
}));

vi.mock('./aiAgentSystemPrompt', () => ({ AI_SYSTEM_PROMPT_BASE: 'base', AI_SYSTEM_PROMPT_TAIL: 'tail' }));
vi.mock('./aiToolIndex', () => ({ composeStaticSystemPrompt: () => 'base\nindex\ntail', renderPageContextToolBlocks: () => '', resolveToolIndexMode: () => 'lazy' }));
vi.mock('./aiAgentSdkTools', () => ({ listChatSurfaceToolNames: () => [] }));
vi.mock('./brainDeviceContext', () => ({ getActiveDeviceContext: vi.fn().mockResolvedValue({ entries: [], olderCount: 0 }) }));
vi.mock('./llm/llmConfigResolver', () => ({
  LlmUnavailableError: class LlmUnavailableError extends Error {},
}));

// W03 Task 9 (#7601): createSession picks its model through the registry.
vi.mock('./aiModels/candidateLoader', () => ({ readOrgPartnerId: vi.fn(async () => 'partner-1') }));
vi.mock('./aiModels/sessionModel', () => ({
  chooseSessionModel: vi.fn(async () => ({
    offeringId: 'off-1', offeringPartnerId: 'partner-1', options: null,
    model: 'claude-sonnet-4-6', billingSource: 'platform',
  })),
}));

import { createSession } from './aiAgent';
import { chooseSessionModel } from './aiModels/sessionModel';
import { readOrgPartnerId } from './aiModels/candidateLoader';

const ORG_A = 'aaaaaaaa-1111-4222-8333-444455556666';
const ORG_B = 'bbbbbbbb-1111-4222-8333-444455556666';
const DEVICE_ID = 'dddddddd-1111-4222-8333-444455556666';

function devSelect(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
    }),
  };
}

/** Partner-scope login: no home org, accessibleOrgIds[0] is NOT the device org. */
function partnerAuth(overrides: Record<string, unknown> = {}): any {
  return {
    scope: 'partner',
    user: { id: 'user-1' },
    orgId: undefined,
    accessibleOrgIds: [ORG_A, ORG_B],
    canAccessOrg: (id: string) => id === ORG_A || id === ORG_B,
    orgCondition: () => undefined,
    ...overrides,
  };
}

/** Org-scope login: one org, the classic single-tenant technician. */
function orgAuth(overrides: Record<string, unknown> = {}): any {
  return {
    scope: 'organization',
    user: { id: 'user-2' },
    orgId: ORG_A,
    accessibleOrgIds: [ORG_A],
    canAccessOrg: (id: string) => id === ORG_A,
    orgCondition: () => undefined,
    ...overrides,
  };
}

const devicePageContext = { type: 'device' as const, id: DEVICE_ID, hostname: 'WS-01' };

function expectInsert() {
  const valuesSpy = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'sess-1' }]) });
  insertMock.mockReturnValueOnce({ values: valuesSpy });
  return valuesSpy;
}

describe('createSession page-context org anchoring (#5593)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('anchors a partner-scoped session to the page-context device org, not accessibleOrgIds[0]', async () => {
    // 1st select = org anchor, 2nd = device-memory authorization in the prompt.
    selectMock
      .mockReturnValueOnce(devSelect([{ orgId: ORG_B, siteId: null }]))
      .mockReturnValueOnce(devSelect([{ orgId: ORG_B, siteId: null }]));
    const valuesSpy = expectInsert();

    const result = await createSession(partnerAuth(), { pageContext: devicePageContext });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B }));
    expect(result.orgId).toBe(ORG_B);
    expect(vi.mocked(readOrgPartnerId)).toHaveBeenCalledWith(ORG_B);
    expect(vi.mocked(chooseSessionModel)).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B, surface: 'chat' }));
  });

  it('falls back to accessibleOrgIds[0] when the page-context device is outside the caller org axis', async () => {
    selectMock.mockReturnValue(devSelect([{ orgId: 'cccccccc-1111-4222-8333-444455556666', siteId: null }]));
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), { pageContext: devicePageContext });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_A }));
  });

  it('does not anchor to a device whose site the caller cannot reach (#1047 site axis)', async () => {
    selectMock.mockReturnValue(devSelect([{ orgId: ORG_B, siteId: 'site-OTHER' }]));
    const valuesSpy = expectInsert();

    await createSession(
      partnerAuth({ canAccessSite: (s: string | null) => s === 'site-ALLOWED' }),
      { pageContext: devicePageContext },
    );

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_A }));
  });

  it('never queries devices for a malformed page-context device id', async () => {
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), {
      pageContext: { type: 'device', id: 'not-a-uuid', hostname: 'WS-01' },
    });

    expect(selectMock).not.toHaveBeenCalled();
    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_A }));
  });

  it('leaves the org-scoped path unchanged (session stays on the login org)', async () => {
    selectMock.mockReturnValue(devSelect([{ orgId: ORG_A, siteId: null }]));
    const valuesSpy = expectInsert();

    await createSession(orgAuth(), { pageContext: devicePageContext });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_A }));
  });

  it('leaves the device-bound path unchanged: options.deviceId still drives the org', async () => {
    // Single device lookup (the deviceId branch); the anchor branch is skipped.
    selectMock.mockReturnValue(devSelect([{ id: DEVICE_ID, orgId: ORG_B, siteId: null }]));
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), { deviceId: DEVICE_ID });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B, deviceId: DEVICE_ID }));
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('prefers the page-context device org over a caller that already has a home org (#5684)', async () => {
    // The web client pins an org in the selector; a partner tech opening a
    // device in ANOTHER org must still get a session in the device's org, so
    // the page-context anchor has to outrank `auth.orgId`, not just the
    // `accessibleOrgIds[0]` fallback.
    selectMock
      .mockReturnValueOnce(devSelect([{ orgId: ORG_B, siteId: null }]))
      .mockReturnValueOnce(devSelect([{ orgId: ORG_B, siteId: null }]));
    const valuesSpy = expectInsert();

    const result = await createSession(partnerAuth({ orgId: ORG_A }), {
      pageContext: devicePageContext,
    });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B }));
    expect(result.orgId).toBe(ORG_B);
  });

  it('leaves an explicit options.orgId authoritative over the page context', async () => {
    selectMock.mockReturnValue(devSelect([{ orgId: ORG_B, siteId: null }]));
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), { orgId: ORG_A, pageContext: devicePageContext });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_A }));
  });

  it('ignores a non-device page context (no device lookup, previous fallback stands)', async () => {
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), {
      pageContext: { type: 'dashboard', orgName: 'Summit Peak' },
    });

    expect(selectMock).not.toHaveBeenCalled();
    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_A }));
  });
});

describe('createSession records the page-context org anchor server-side (#6675)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function snapshotOf(valuesSpy: ReturnType<typeof vi.fn>) {
    return (valuesSpy.mock.calls[0]![0] as { contextSnapshot: Record<string, unknown> | null }).contextSnapshot;
  }

  it('marks the snapshot when the session org came from the page device', async () => {
    selectMock.mockReturnValue(devSelect([{ orgId: ORG_B, siteId: null }]));
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), { pageContext: devicePageContext });

    expect(snapshotOf(valuesSpy)).toEqual({ ...devicePageContext, orgAnchor: 'page_context' });
  });

  it('marks the org as chosen by nobody when the page device is not reachable (no default)', async () => {
    selectMock.mockReturnValue(devSelect([{ orgId: 'cccccccc-1111-4222-8333-444455556666', siteId: null }]));
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), { pageContext: devicePageContext });

    expect(snapshotOf(valuesSpy)).toEqual({ ...devicePageContext, orgAnchor: 'fallback' });
  });

  it('a caller with one org did not need to choose it', async () => {
    selectMock.mockReturnValue(devSelect([{ orgId: 'cccccccc-1111-4222-8333-444455556666', siteId: null }]));
    const valuesSpy = expectInsert();
    const auth = partnerAuth();

    await createSession({ ...auth, accessibleOrgIds: [auth.accessibleOrgIds![0]!] } as never, { pageContext: devicePageContext });

    expect(snapshotOf(valuesSpy)).toEqual(devicePageContext);
  });

  it('does not mark the snapshot when an explicit orgId chose the org', async () => {
    selectMock.mockReturnValue(devSelect([{ orgId: ORG_B, siteId: null }]));
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), { orgId: ORG_B, pageContext: devicePageContext });

    expect(snapshotOf(valuesSpy)).toEqual(devicePageContext);
  });

  it('never trusts an anchor sent by the client', async () => {
    selectMock.mockReturnValue(devSelect([{ orgId: 'cccccccc-1111-4222-8333-444455556666', siteId: null }]));
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), {
      pageContext: { ...devicePageContext, orgAnchor: 'page_context' } as never,
    });

    expect(snapshotOf(valuesSpy)).toEqual({ ...devicePageContext, orgAnchor: 'fallback' });
  });
});

// #9529: the sidebar opened from a page with no device/topology context now
// sends the header's selected org as `orgId`. The server must bind the session
// to it (not `accessibleOrgIds[0]`), re-check access, and NOT record it as a
// #6675 write anchor: it is an explicit choice, like any other `orgId`.
describe('createSession binds to the header-selected org (#9529)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function snapshotOf(valuesSpy: ReturnType<typeof vi.fn>) {
    return (valuesSpy.mock.calls[0]![0] as { contextSnapshot: Record<string, unknown> | null }).contextSnapshot;
  }

  it('binds a partner session with no page context to the selected org, not accessibleOrgIds[0]', async () => {
    const valuesSpy = expectInsert();

    const result = await createSession(partnerAuth(), { orgId: ORG_B });

    expect(result.orgId).toBe(ORG_B);
    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B, contextSnapshot: null }));
    expect(vi.mocked(readOrgPartnerId)).toHaveBeenCalledWith(ORG_B);
    expect(vi.mocked(chooseSessionModel)).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B }));
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('binds a non-device page (dashboard) to the selected org without recording a page anchor', async () => {
    const valuesSpy = expectInsert();
    const dashboard = { type: 'dashboard' as const, orgName: 'Org B' };

    await createSession(partnerAuth(), { orgId: ORG_B, pageContext: dashboard });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B }));
    expect(snapshotOf(valuesSpy)).toEqual(dashboard);
  });

  it('refuses a selected org the caller cannot reach instead of falling back to another org', async () => {
    await expect(
      createSession(partnerAuth(), { orgId: 'cccccccc-1111-4222-8333-444455556666' }),
    ).rejects.toThrow('Access denied to this organization');
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('still falls back to accessibleOrgIds[0] when no org is selected (All organizations, mobile)', async () => {
    const valuesSpy = expectInsert();

    await createSession(partnerAuth(), {});

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_A }));
  });
});
