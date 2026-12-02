/**
 * `sendCommandToAgentOnce` (#12956 W03b, D6, B20): the guarded local write of
 * the one-shot delivery. It checks, synchronously and immediately before the
 * write, that the live connection is the bound one (token), is not parked, is
 * trusted by exactly the predicate `sendCommandToAgent` uses, and that the
 * bound deadline has not passed. A refusal writes nothing; a throw from
 * `ws.send` is "could not confirm", never "not sent".
 *
 * Drives the real socket map (`registerConnection`); fakes only the edges
 * (Redis, presence, role, trust mode, capability evaluation), the same way
 * `services/commandDeliveryBaseline.test.ts` does. Reads nothing from disk.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/redis')>()),
  getRedis: vi.fn(() => null),
  getRedisConnection: vi.fn(() => null),
  isRedisAvailable: vi.fn(() => false),
}));

vi.mock('../services/agentPresence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/agentPresence')>()),
  readAgentPresence: vi.fn(async () => null),
  probeAgentPresence: vi.fn(async () => ({ present: false })),
  setAgentPresence: vi.fn(async () => {}),
  refreshAgentPresence: vi.fn(async () => true),
  clearAgentPresence: vi.fn(async () => true),
  clearAgentPresenceUnfenced: vi.fn(async () => {}),
}));

vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  breezeRole: vi.fn(() => 'all'),
}));

vi.mock('../config/partnerTrustMode', () => ({
  partnerTrustMode: vi.fn(() => 'off'),
}));

vi.mock('../services/partnerTrust', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/partnerTrust')>()),
  evaluateCapability: vi.fn(async () => ({ allow: true })),
}));

vi.mock('../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/sentry')>()),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import {
  isAgentConnected,
  registerConnection,
  sendCommandToAgent,
  sendCommandToAgentOnce,
  type AgentCommand,
} from './agentWs';
import type { OneShotBinding, OneShotWriteOutcome } from '../services/agentCommandOneShot';
import { clearAgentPresenceUnfenced } from '../services/agentPresence';
import { breezeRole } from '../config/env';
import { partnerTrustMode } from '../config/partnerTrustMode';
import { evaluateCapability } from '../services/partnerTrust';

const TOKEN = 'conn-token-once';
let seq = 0;
function nextAgent(label: string): string {
  seq += 1;
  return `once-${label}-${seq}`;
}

type FakeWs = { send: Mock<(data: string) => void>; close: Mock<(code?: number, reason?: string) => void> };
function fakeWs(): FakeWs {
  return { send: vi.fn<(data: string) => void>(), close: vi.fn<(code?: number, reason?: string) => void>() };
}

type ConnOpts = { parked?: boolean; trustState?: 'trusted' | 'probation' | 'restricted'; connectionToken?: string };
function connect(agentId: string, opts: ConnOpts = {}): FakeWs {
  const ws = fakeWs();
  registerConnection(agentId, ws, {
    partnerId: 'partner-1',
    trustState: opts.trustState ?? 'trusted',
    parked: opts.parked,
    connectionToken: opts.connectionToken ?? TOKEN,
  });
  return ws;
}

function command(type = 'manage_services'): AgentCommand {
  return { id: `cmd-${seq}`, type, payload: { action: 'restart', name: 'Spooler' } } as AgentCommand;
}

function binding(agentId: string, overrides: Partial<OneShotBinding> = {}): OneShotBinding {
  return { agentId, instanceId: 'inst-self', connectionToken: TOKEN, deadlineAt: Date.now() + 15_000, ...overrides };
}

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(breezeRole).mockReturnValue('all');
  vi.mocked(partnerTrustMode).mockReturnValue('off');
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  errorSpy.mockRestore();
});

interface OnceRow {
  row: string;
  arrange: () => { agentId: string; ws: FakeWs | null; bind?: Partial<OneShotBinding> };
  type?: string;
  outcome: OneShotWriteOutcome;
  write: boolean;
  connectedAfter: boolean;
}

const ROWS: OnceRow[] = [
  {
    row: 'no connection → not_sent no_connection',
    arrange: () => ({ agentId: nextAgent('none'), ws: null }),
    outcome: { outcome: 'not_sent', reason: 'no_connection' }, write: false, connectedAfter: false,
  },
  {
    row: 'a different connection (token changed after the claim) → not_sent token_mismatch',
    arrange: () => {
      const agentId = nextAgent('token');
      return { agentId, ws: connect(agentId, { connectionToken: 'newer-connection' }) };
    },
    outcome: { outcome: 'not_sent', reason: 'token_mismatch' }, write: false, connectedAfter: true,
  },
  {
    row: 'parked connection → not_sent parked',
    arrange: () => {
      const agentId = nextAgent('parked');
      return { agentId, ws: connect(agentId, { parked: true }) };
    },
    outcome: { outcome: 'not_sent', reason: 'parked' }, write: false, connectedAfter: true,
  },
  {
    row: 'untrusted connection, trust mode enforce → not_sent untrusted',
    arrange: () => {
      vi.mocked(partnerTrustMode).mockReturnValue('enforce');
      const agentId = nextAgent('untrusted');
      return { agentId, ws: connect(agentId, { trustState: 'probation' }) };
    },
    outcome: { outcome: 'not_sent', reason: 'untrusted' }, write: false, connectedAfter: true,
  },
  {
    row: 'deadline already passed → not_sent deadline_passed',
    arrange: () => {
      const agentId = nextAgent('late');
      return { agentId, ws: connect(agentId), bind: { deadlineAt: Date.now() - 1 } };
    },
    outcome: { outcome: 'not_sent', reason: 'deadline_passed' }, write: false, connectedAfter: true,
  },
  {
    row: 'deadline exactly now → not_sent deadline_passed (strictly before the deadline only)',
    arrange: () => {
      vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
      const agentId = nextAgent('edge');
      return { agentId, ws: connect(agentId), bind: { deadlineAt: 1_000_000 } };
    },
    outcome: { outcome: 'not_sent', reason: 'deadline_passed' }, write: false, connectedAfter: true,
  },
  {
    row: 'bound, trusted, in time → written',
    arrange: () => {
      const agentId = nextAgent('ok');
      return { agentId, ws: connect(agentId) };
    },
    outcome: { outcome: 'written' }, write: true, connectedAfter: true,
  },
  {
    row: 'ws.send throws → could_not_confirm write_threw, connection evicted as sendCommandToAgent does',
    arrange: () => {
      const agentId = nextAgent('throw');
      const ws = connect(agentId);
      ws.send.mockImplementation(() => { throw new Error('socket closed mid-frame'); });
      return { agentId, ws };
    },
    outcome: { outcome: 'could_not_confirm', reason: 'write_threw' }, write: true, connectedAfter: false,
  },
];

describe('sendCommandToAgentOnce', () => {
  it.each(ROWS.map((r) => [r.row, r] as const))('%s', (_name, r) => {
    const { agentId, ws, bind } = r.arrange();
    const cmd = command(r.type);
    expect(sendCommandToAgentOnce(binding(agentId, bind), cmd)).toEqual(r.outcome);
    if (ws) {
      expect(ws.send).toHaveBeenCalledTimes(r.write ? 1 : 0);
      if (r.write) expect(ws.send).toHaveBeenCalledWith(JSON.stringify(cmd));
    }
    expect(isAgentConnected(agentId)).toBe(r.connectedAfter);
    if (ws && !r.connectedAfter) expect(clearAgentPresenceUnfenced).toHaveBeenCalledWith(agentId);
  });

  it('throws in the worker role, like sendCommandToAgent, and writes nothing', () => {
    const agentId = nextAgent('worker');
    const ws = connect(agentId);
    vi.mocked(breezeRole).mockReturnValue('worker');
    expect(() => sendCommandToAgentOnce(binding(agentId), command())).toThrow(/socket-local and cannot run in the worker role/);
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('never falls back to another connection: the bound token is refused even when the agent is connected', () => {
    const agentId = nextAgent('no-fallback');
    const ws = connect(agentId, { connectionToken: 'replacement' });
    expect(sendCommandToAgentOnce(binding(agentId, { connectionToken: TOKEN }), command()))
      .toEqual({ outcome: 'not_sent', reason: 'token_mismatch' });
    expect(ws.send).not.toHaveBeenCalled();
  });

  // The trust predicate is shared with sendCommandToAgent, not copied: for
  // every combination the two agree on whether the frame is written.
  describe('agrees with sendCommandToAgent on parked and trust gates', () => {
    const modes = ['off', 'shadow', 'enforce'] as const;
    const states = ['trusted', 'probation', 'restricted'] as const;
    const types = ['manage_services', 'self_uninstall'] as const;
    const cases = modes.flatMap((mode) => states.flatMap((trustState) =>
      types.flatMap((type) => [false, true].map((parked) => ({ mode, trustState, type, parked })))));
    it.each(cases)('mode=$mode trust=$trustState type=$type parked=$parked', ({ mode, trustState, type, parked }) => {
      vi.mocked(partnerTrustMode).mockReturnValue(mode);
      const ordinary = nextAgent('parity-a');
      const ordinaryWs = connect(ordinary, { trustState, parked });
      const once = nextAgent('parity-b');
      const onceWs = connect(once, { trustState, parked });

      const sent = sendCommandToAgent(ordinary, command(type));
      const ordinaryEvaluations = vi.mocked(evaluateCapability).mock.calls.length;
      vi.mocked(evaluateCapability).mockClear();
      const result = sendCommandToAgentOnce(binding(once), command(type));

      expect(result.outcome === 'written').toBe(sent);
      expect(onceWs.send).toHaveBeenCalledTimes(ordinaryWs.send.mock.calls.length);
      // The shadow-mode capability evaluation fires the same way on both paths.
      expect(vi.mocked(evaluateCapability).mock.calls.length).toBe(ordinaryEvaluations);
      if (!sent) {
        expect(result).toEqual({ outcome: 'not_sent', reason: parked && type !== 'self_uninstall' ? 'parked' : 'untrusted' });
      }
    });
  });
});
