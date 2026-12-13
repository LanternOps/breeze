import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  resolveEffectiveAgentSystem: vi.fn(),
  isCircuitOpen: vi.fn(),
  readAiKillState: vi.fn(),
}));

vi.mock('./effectivePolicy', () => ({ resolveEffectiveAgentSystem: h.resolveEffectiveAgentSystem }));
vi.mock('./agentCircuit', () => ({ isCircuitOpen: h.isCircuitOpen }));
vi.mock('../aiKillState', () => ({ readAiKillState: h.readAiKillState }));
vi.mock('../../db', () => ({
  getCurrentDbAccessContext: () => ({ scope: 'system' }),
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: <T>(fn: () => T) => fn(),
  withDbTransaction: <T>(fn: () => T) => fn(),
}));

import { resolveTicketReplyMode } from './ticketReplyMode';

const ORG = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';

function arrange(over: { circuitOpen?: boolean; killed?: boolean; mode?: string; enabled?: boolean; replyMode?: string } = {}) {
  h.resolveEffectiveAgentSystem.mockResolvedValue({
    agentId: AGENT,
    kind: 'helpdesk',
    effective: {
      enabled: over.enabled ?? true,
      mode: over.mode ?? 'shadow',
      triggers: { ticketReplyMode: 'replyMode' in over ? over.replyMode : 'review' },
    },
  });
  h.isCircuitOpen.mockResolvedValue(over.circuitOpen ?? false);
  h.readAiKillState.mockResolvedValue({ killed: over.killed ?? false, epoch: 1 });
}

describe('resolveTicketReplyMode (W07 #4176, W00 C7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    arrange();
  });

  it('resolves review when the org row says review and nothing has tripped', async () => {
    expect(await resolveTicketReplyMode(ORG)).toEqual({ mode: 'review', agentId: AGENT, reason: 'ok' });
    expect(h.resolveEffectiveAgentSystem).toHaveBeenCalledWith(ORG, 'helpdesk');
  });

  it.each([
    ['circuit_open', { circuitOpen: true }],
    ['kill_switch', { killed: true }],
    ['agent_off', { mode: 'off' }],
    ['agent_off', { enabled: false }],
    ['mode_draft', { replyMode: 'draft' }],
    ['mode_draft', { replyMode: undefined }],
  ] as const)('resolves draft when %s (%o)', async (reason, over) => {
    arrange(over);
    expect(await resolveTicketReplyMode(ORG)).toEqual({ mode: 'draft', agentId: AGENT, reason });
  });

  it('resolves draft with no_agent when the org has no helpdesk agent', async () => {
    h.resolveEffectiveAgentSystem.mockResolvedValue(null);
    expect(await resolveTicketReplyMode(ORG)).toEqual({ mode: 'draft', agentId: null, reason: 'no_agent' });
  });

  it('resolves draft, not a throw, when the policy read fails', async () => {
    h.resolveEffectiveAgentSystem.mockRejectedValueOnce(new Error('db down'));
    expect((await resolveTicketReplyMode(ORG)).mode).toBe('draft');
  });

  it('resolves draft, not a throw, when the circuit read fails', async () => {
    h.isCircuitOpen.mockRejectedValueOnce(new Error('db down'));
    expect((await resolveTicketReplyMode(ORG)).mode).toBe('draft');
  });
});
