/**
 * A V3 viewer ticket names one agent socket (#13656 W3a1). The three session
 * routes re-prove it, for the session's own agent, after the session is loaded
 * and before they look at the local socket: the agent may have reconnected
 * since the ticket was redeemed. Redemption itself is covered on real Redis by
 * __tests__/integration/remoteTicketGeneration.integration.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  findAgentSocketByToken, isAgentConnected, sendCommandToAgent, authorizeConsumedRemoteWsTicket, consumeRemoteWsUpgradeTicket,
} = vi.hoisted(() => ({
  findAgentSocketByToken: vi.fn(),
  isAgentConnected: vi.fn(),
  sendCommandToAgent: vi.fn(),
  authorizeConsumedRemoteWsTicket: vi.fn(),
  consumeRemoteWsUpgradeTicket: vi.fn(),
}));
vi.mock('./agentWs', () => ({
  findAgentSocketByToken, isAgentConnected, sendCommandToAgent, sendDesktopIceCandidateToAgent: vi.fn(),
}));
vi.mock('../services/remoteWsAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/remoteWsAuthorization')>()),
  authorizeConsumedRemoteWsTicket, consumeRemoteWsUpgradeTicket,
}));
vi.mock('../services/desktopSessionFinalization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/desktopSessionFinalization')>()),
  recoverDesktopFinalizationOrphan: vi.fn(async () => 'not_orphaned'),
}));

import { createDesktopWsRoutes } from './desktopWs';
import { holdsTicketSocket, ticketSocketRefusal } from './remoteTicketSocket';
import { createTerminalWsRoutes } from './terminalWs';
import { createTunnelWsRoutes } from './tunnelWs';

const OWNER = { instanceId: 'instance-1', connectionToken: 'token-1', epoch: 100, slot: 'api-1' };

describe('holdsTicketSocket', () => {
  it.each([
    ['the named socket', { agentId: 'agent-1', epoch: 100 }, null],
    ['no such socket here', null, 'generation_mismatch'],
    ['the socket under another epoch', { agentId: 'agent-1', epoch: 101 }, 'generation_mismatch'],
    ['a socket whose epoch is not known yet', { agentId: 'agent-1', epoch: null }, 'owner_unavailable'],
    ["another agent's socket", { agentId: 'agent-2', epoch: 100 }, 'generation_mismatch'],
  ])('%s', (_name, socket, refusal) => {
    findAgentSocketByToken.mockReturnValue(socket);
    expect(ticketSocketRefusal(OWNER, 'agent-1')).toBe(refusal);
    expect(holdsTicketSocket(OWNER, 'agent-1')).toBe(refusal === null);
    expect(findAgentSocketByToken).toHaveBeenCalledWith('token-1');
  });
});

describe.each([
  { kind: 'terminal' as const, create: createTerminalWsRoutes },
  { kind: 'desktop' as const, create: createDesktopWsRoutes },
  { kind: 'tunnel' as const, create: createTunnelWsRoutes },
])('$kind route', ({ kind, create }) => {
  const sharedLeases = { release: vi.fn(), acquire: vi.fn() };

  /** Through the route's own upgrade middleware; only redemption and the session load are stubbed. */
  async function open(mode: 'pre_upgrade' | 'post_upgrade', owner?: typeof OWNER) {
    vi.stubEnv('REMOTE_WS_AUTH_MODE', mode);
    vi.stubEnv('REMOTE_WS_LEGACY_TICKET_WRITER_DRAINED_AT', '2026-01-01T00:00:00Z');
    vi.stubEnv('REMOTE_WS_LEGACY_VIEWER_ISSUER_DRAINED_AT', '2026-01-01T00:00:00Z');
    const sessionId = randomUUID();
    sharedLeases.release.mockResolvedValue(true);
    sharedLeases.acquire.mockResolvedValue({
      ok: true, claim: { kind, sessionId, connectionId: 'c', generation: 1n, instanceId: 'instance-1', leaseToken: 'l', safeForwardingUntilMonotonicMs: 1 },
    });
    const bound = owner ? { owner } : {};
    consumeRemoteWsUpgradeTicket.mockResolvedValue({ ok: true, ticket: { sessionId, sessionType: kind, userId: 'user-1', ...bound } });
    authorizeConsumedRemoteWsTicket.mockResolvedValue({
      ok: true, context: {
        sessionId, sessionType: kind, userId: 'user-1', orgId: 'org-1', siteId: null,
        deviceId: 'device-1', agentId: 'agent-1', ...bound,
      },
    });
    let handlers!: { onOpen: (event: unknown, ws: unknown) => Promise<void> };
    const upgrade = (createEvents: (c: unknown) => typeof handlers) => (c: unknown) => {
      handlers = createEvents(c);
      return new Response('upgraded');
    };
    const response = await create(upgrade as never, { sharedLeases: sharedLeases as never }).request(`/${sessionId}/ws?ticket=ticket-1`);
    expect(await response.text()).toBe('upgraded');
    const ws = { send: vi.fn(), close: vi.fn() };
    await handlers.onOpen({}, ws);
    return ws;
  }

  afterEach(() => { vi.unstubAllEnvs(); });

  beforeEach(() => {
    vi.clearAllMocks();
    // Past the generation check the route stops at its next one, `Agent offline`.
    isAgentConnected.mockReturnValue(false);
  });

  it.each(['pre_upgrade', 'post_upgrade'] as const)('refuses a ticket whose socket is gone, before the local socket check (%s)', async (mode) => {
    isAgentConnected.mockReturnValue(true);
    findAgentSocketByToken.mockReturnValue(null);
    const ws = await open(mode, OWNER);
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(ws.close.mock.calls[0]![0]).toBe(4001);
    expect(isAgentConnected).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(sharedLeases.release).toHaveBeenCalledTimes(1);
  });

  it("refuses a ticket that names another agent's socket", async () => {
    isAgentConnected.mockReturnValue(true);
    findAgentSocketByToken.mockReturnValue({ agentId: 'agent-2', epoch: 100 });
    expect((await open('pre_upgrade', OWNER)).close.mock.calls[0]![0]).toBe(4001);
    expect(isAgentConnected).not.toHaveBeenCalled();
  });

  it('goes on to the local socket check when the socket is the one the ticket names', async () => {
    findAgentSocketByToken.mockReturnValue({ agentId: 'agent-1', epoch: 100 });
    expect((await open('pre_upgrade', OWNER)).close).toHaveBeenCalledWith(4002, 'Agent offline');
  });

  it('asks nothing for a ticket without an owner', async () => {
    expect((await open('pre_upgrade')).close).toHaveBeenCalledWith(4002, 'Agent offline');
    expect(findAgentSocketByToken).not.toHaveBeenCalled();
  });
});
