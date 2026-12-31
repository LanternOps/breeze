/**
 * `sendCommandToAgentOnce` (#12956 W03b, D6, B20): the guarded local write of
 * the one-shot delivery. It checks, synchronously and immediately before the
 * write, that the live connection is the bound one (token), is not parked, is
 * `trusted` in every partner-trust mode, and that the bound deadline has not
 * passed by database time (the caller's clock reading plus local monotonic
 * time since it was issued; this process's wall clock never decides it). A
 * refusal writes nothing; a throw from `ws.send` is "could not confirm",
 * never "not sent".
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
  releaseAgentPresence: vi.fn(async () => 'released' as const),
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
import type { DatabaseClockReading, OneShotBinding, OneShotWriteOutcome } from '../services/agentCommandOneShot';
import { releaseAgentPresence } from '../services/agentPresence';
import { breezeRole } from '../config/env';
import { partnerTrustMode } from '../config/partnerTrustMode';
import { evaluateCapability } from '../services/partnerTrust';

const TOKEN = 'conn-token-once';
let seq = 0;
function nextAgent(label: string): string {
  seq += 1;
  return `once-${label}-${seq}`;
}

// `readyState` as the ws library reports it: 1 OPEN, 2 CLOSING, 3 CLOSED.
type FakeWs = { readyState: number; send: Mock<(data: string) => void>; close: Mock<(code?: number, reason?: string) => void> };
function fakeWs(readyState = 1): FakeWs {
  return { readyState, send: vi.fn<(data: string) => void>(), close: vi.fn<(code?: number, reason?: string) => void>() };
}

type ConnOpts = { parked?: boolean; trustState?: 'trusted' | 'probation' | 'restricted'; connectionToken?: string; readyState?: number };
function connect(agentId: string, opts: ConnOpts = {}): FakeWs {
  const ws = fakeWs(opts.readyState);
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

/**
 * A reading of the database clock issued `issuedMsAgo` of local monotonic time
 * ago. By default the database and this process agree (`Date.now()`).
 */
function clockNow(dbNowMs: number = Date.now(), issuedMsAgo = 0): DatabaseClockReading {
  return { dbNowMs, readStartedAt: performance.now() - issuedMsAgo };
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
  arrange: () => { agentId: string; ws: FakeWs | null; bind?: Partial<OneShotBinding>; clock?: DatabaseClockReading };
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
  // The ws library discards a write to a socket that is closing, without an
  // error: a write there would be reported written with nothing on the wire.
  ...([2, 3] as const).map((readyState): OnceRow => ({
    row: `the bound connection is ${readyState === 2 ? 'closing' : 'closed'} → not_sent no_connection`,
    arrange: () => {
      const agentId = nextAgent(`ready-${readyState}`);
      return { agentId, ws: connect(agentId, { readyState }) };
    },
    outcome: { outcome: 'not_sent', reason: 'no_connection' }, write: false, connectedAfter: true,
  })),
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
  // The deadline is database time. The writer bounds it by the caller's
  // reading of the database clock plus local monotonic time since the read
  // was issued; its own wall clock (`Date.now()`) never decides it.
  {
    row: 'wall clock 60 s behind the database, deadline passed by database time → not_sent deadline_passed',
    arrange: () => {
      vi.useFakeTimers({ now: 940_000, toFake: ['Date'] }); // the wall clock still sees 59 s left
      const agentId = nextAgent('slow-wall');
      return { agentId, ws: connect(agentId), bind: { deadlineAt: 999_000 }, clock: clockNow(1_000_000) };
    },
    outcome: { outcome: 'not_sent', reason: 'deadline_passed' }, write: false, connectedAfter: true,
  },
  {
    row: 'wall clock 60 s ahead of the database, deadline 10 s ahead by database time → written',
    arrange: () => {
      vi.useFakeTimers({ now: 1_060_000, toFake: ['Date'] }); // the wall clock sees the deadline 50 s ago
      const agentId = nextAgent('fast-wall');
      return { agentId, ws: connect(agentId), bind: { deadlineAt: 1_010_000 }, clock: clockNow(1_000_000) };
    },
    outcome: { outcome: 'written' }, write: true, connectedAfter: true,
  },
  {
    row: 'local time elapsed since the reading counts: read 100 ms before the deadline, issued 150 ms ago → not_sent deadline_passed',
    arrange: () => {
      const agentId = nextAgent('elapsed');
      const deadlineAt = Date.now() + 15_000;
      return { agentId, ws: connect(agentId), bind: { deadlineAt }, clock: clockNow(deadlineAt - 100, 150) };
    },
    outcome: { outcome: 'not_sent', reason: 'deadline_passed' }, write: false, connectedAfter: true,
  },
  {
    row: 'read 100 ms before the deadline, issued just now → written (the control for the row above)',
    arrange: () => {
      const agentId = nextAgent('elapsed-ok');
      const deadlineAt = Date.now() + 15_000;
      return { agentId, ws: connect(agentId), bind: { deadlineAt }, clock: clockNow(deadlineAt - 100, 0) };
    },
    outcome: { outcome: 'written' }, write: true, connectedAfter: true,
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
    const { agentId, ws, bind, clock } = r.arrange();
    const cmd = command(r.type);
    expect(sendCommandToAgentOnce(binding(agentId, bind), cmd, clock ?? clockNow())).toEqual(r.outcome);
    if (ws) {
      expect(ws.send).toHaveBeenCalledTimes(r.write ? 1 : 0);
      if (r.write) expect(ws.send).toHaveBeenCalledWith(JSON.stringify(cmd));
    }
    expect(isAgentConnected(agentId)).toBe(r.connectedAfter);
    // Fenced by the evicted connection's own identity (#13656 W2a).
    if (ws && !r.connectedAfter) {
      expect(releaseAgentPresence).toHaveBeenCalledWith(agentId, expect.objectContaining({ connectionToken: expect.any(String) }));
    }
  });

  it('throws in the worker role, like sendCommandToAgent, and writes nothing', () => {
    const agentId = nextAgent('worker');
    const ws = connect(agentId);
    vi.mocked(breezeRole).mockReturnValue('worker');
    expect(() => sendCommandToAgentOnce(binding(agentId), command(), clockNow())).toThrow(/socket-local and cannot run in the worker role/);
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('never falls back to another connection: the bound token is refused even when the agent is connected', () => {
    const agentId = nextAgent('no-fallback');
    const ws = connect(agentId, { connectionToken: 'replacement' });
    expect(sendCommandToAgentOnce(binding(agentId, { connectionToken: TOKEN }), command(), clockNow()))
      .toEqual({ outcome: 'not_sent', reason: 'token_mismatch' });
    expect(ws.send).not.toHaveBeenCalled();
  });

  // The one-shot send writes only to a socket whose trust state is `trusted`,
  // in every partner-trust mode and for every command type. A healthy agent's
  // socket is `trusted` in each mode (mode off never resolves trust, so every
  // socket opens `trusted`; shadow and enforce carry the partner's state), so
  // it stays sendable. The trust check comes first, so a refused one-shot
  // fires no shadow-mode capability evaluation; a trusted parked socket is
  // then refused by the shared refusal.
  describe('writes only to a trusted socket, in every trust mode', () => {
    const modes = ['off', 'shadow', 'enforce'] as const;
    const states = ['trusted', 'probation', 'restricted'] as const;
    const types = ['manage_services', 'self_uninstall'] as const;
    const cases = modes.flatMap((mode) => states.flatMap((trustState) =>
      types.flatMap((type) => [false, true].map((parked) => ({ mode, trustState, type, parked })))));
    it.each(cases)('mode=$mode trust=$trustState type=$type parked=$parked', async ({ mode, trustState, type, parked }) => {
      vi.mocked(partnerTrustMode).mockReturnValue(mode);
      const agentId = nextAgent('trust');
      const ws = connect(agentId, { trustState, parked });

      const result = await sendCommandToAgentOnce(binding(agentId), command(type), clockNow());

      if (trustState !== 'trusted') {
        expect(result).toEqual({ outcome: 'not_sent', reason: 'untrusted' });
      } else if (parked && type !== 'self_uninstall') {
        expect(result).toEqual({ outcome: 'not_sent', reason: 'parked' });
      } else {
        expect(result).toEqual({ outcome: 'written' });
      }
      expect(ws.send).toHaveBeenCalledTimes(result.outcome === 'written' ? 1 : 0);
      expect(evaluateCapability).not.toHaveBeenCalled();
    });

    // The ordinary send keeps its own trust gate (commandDeliveryBaseline.test.ts
    // records it): in shadow mode it still writes to a probation socket.
    it('the ordinary send is unchanged: shadow mode, probation socket → sendCommandToAgent writes, the one-shot does not', () => {
      vi.mocked(partnerTrustMode).mockReturnValue('shadow');
      const ordinary = nextAgent('ordinary-shadow');
      const ordinaryWs = connect(ordinary, { trustState: 'probation' });
      const once = nextAgent('once-shadow');
      const onceWs = connect(once, { trustState: 'probation' });

      expect(sendCommandToAgent(ordinary, command())).toBe(true);
      expect(ordinaryWs.send).toHaveBeenCalledTimes(1);
      expect(vi.mocked(evaluateCapability)).toHaveBeenCalledTimes(1);
      expect(sendCommandToAgentOnce(binding(once), command(), clockNow())).toEqual({ outcome: 'not_sent', reason: 'untrusted' });
      expect(vi.mocked(evaluateCapability)).toHaveBeenCalledTimes(1);
      expect(onceWs.send).not.toHaveBeenCalled();
    });
  });
});
