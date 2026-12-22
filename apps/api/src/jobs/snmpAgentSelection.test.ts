import { describe, expect, it } from 'vitest';
import {
  buildSnmpAgentCandidates,
  pickSnmpAgent,
  rankSnmpAgentCandidates,
  type SnmpAgentCandidate,
} from './snmpAgentSelection';

const OLD = new Date('2025-01-01T00:00:00Z');
const MID = new Date('2025-06-01T00:00:00Z');
const NEW = new Date('2026-01-01T00:00:00Z');

function candidate(overrides: Partial<SnmpAgentCandidate> & { deviceId: string }): SnmpAgentCandidate {
  return {
    agentId: `agent-${overrides.deviceId}`,
    deviceRole: 'workstation',
    enrolledAt: MID,
    addresses: [],
    ...overrides,
  };
}

const order = (ranked: SnmpAgentCandidate[]) => ranked.map((c) => c.deviceId);

describe('rankSnmpAgentCandidates (#8950)', () => {
  it('prefers an agent with an address on the private target /24 over a server elsewhere', () => {
    const dmzServer = candidate({ deviceId: 'a-dmz', deviceRole: 'server', enrolledAt: OLD, addresses: ['172.16.5.10'] });
    const lanWorkstation = candidate({ deviceId: 'b-lan', addresses: ['192.168.10.42'] });

    expect(pickSnmpAgent([dmzServer, lanWorkstation], '192.168.10.5')).toBe('agent-b-lan');
  });

  it('ranks on-subnet agents first, then server before workstation, then oldest enrolment, then device id', () => {
    const ranked = rankSnmpAgentCandidates(
      [
        candidate({ deviceId: 'f', deviceRole: 'server', enrolledAt: OLD, addresses: ['10.9.9.9'] }),
        candidate({ deviceId: 'e', deviceRole: 'workstation', enrolledAt: OLD, addresses: ['10.1.2.7'] }),
        candidate({ deviceId: 'd', deviceRole: 'server', enrolledAt: NEW, addresses: ['10.1.2.8'] }),
        candidate({ deviceId: 'c', deviceRole: 'server', enrolledAt: MID, addresses: ['10.1.2.9'] }),
        candidate({ deviceId: 'b', deviceRole: 'server', enrolledAt: MID, addresses: ['10.1.2.10'] }),
        candidate({ deviceId: 'a', deviceRole: 'workstation', enrolledAt: OLD, addresses: [] }),
      ],
      '10.1.2.200',
    );

    // b and c tie on subnet, role and enrolment → device id decides.
    expect(order(ranked)).toEqual(['b', 'c', 'd', 'e', 'f', 'a']);
  });

  it('does not treat a neighbouring /24 as the same subnet', () => {
    const neighbour = candidate({ deviceId: 'a', deviceRole: 'server', addresses: ['10.1.20.5'] });
    const sameSlash24 = candidate({ deviceId: 'b', addresses: ['10.1.2.5'] });

    expect(pickSnmpAgent([neighbour, sameSlash24], '10.1.2.1')).toBe('agent-b');
  });

  it('matches on any of the agent interface addresses, ignoring IPv6 and empty ones', () => {
    const multiHomed = candidate({ deviceId: 'b', addresses: [null, 'fe80::1', '', '192.168.1.20'] });
    const server = candidate({ deviceId: 'a', deviceRole: 'server', addresses: ['192.168.2.20'] });

    expect(pickSnmpAgent([server, multiHomed], '192.168.1.1')).toBe('agent-b');
  });

  it.each([
    ['a public IPv4 target', '8.8.8.8'],
    ['an IPv6 target', 'fd00::10'],
    ['a hostname target', 'ups.example.internal'],
    ['an empty target', ''],
  ])('skips the subnet step for %s and goes straight to server-first', (_label, target) => {
    // The workstation shares the address textually (or would by /24 on a
    // public block); none of it may count when the target has no private /24.
    const workstation = candidate({ deviceId: 'a', enrolledAt: OLD, addresses: ['8.8.8.9', 'fd00::11'] });
    const server = candidate({ deviceId: 'b', deviceRole: 'server', enrolledAt: NEW });

    expect(pickSnmpAgent([workstation, server], target)).toBe('agent-b');
  });

  it('treats an unknown or missing role as non-server', () => {
    const unknown = candidate({ deviceId: 'a', deviceRole: 'unknown', enrolledAt: OLD });
    const missing = candidate({ deviceId: 'b', deviceRole: null, enrolledAt: OLD });
    const server = candidate({ deviceId: 'c', deviceRole: 'server', enrolledAt: NEW });

    expect(order(rankSnmpAgentCandidates([unknown, missing, server], null))).toEqual(['c', 'a', 'b']);
  });

  it('sorts a missing enrolment date after a known one', () => {
    const undated = candidate({ deviceId: 'a', enrolledAt: null });
    const dated = candidate({ deviceId: 'b', enrolledAt: NEW });

    expect(order(rankSnmpAgentCandidates([undated, dated], null))).toEqual(['b', 'a']);
  });

  it('accepts ISO-string enrolment dates', () => {
    const newer = candidate({ deviceId: 'a', enrolledAt: '2026-01-01T00:00:00.000Z' });
    const older = candidate({ deviceId: 'b', enrolledAt: '2025-01-01T00:00:00.000Z' });

    expect(pickSnmpAgent([newer, older], null)).toBe('agent-b');
  });

  it('never returns a candidate without an agent id', () => {
    const noAgent = candidate({ deviceId: 'a', agentId: null, deviceRole: 'server', addresses: ['10.0.0.2'] });
    const fallback = candidate({ deviceId: 'b' });

    expect(order(rankSnmpAgentCandidates([noAgent, fallback], '10.0.0.1'))).toEqual(['b']);
    expect(pickSnmpAgent([noAgent], '10.0.0.1')).toBeNull();
  });

  it('returns null when there are no candidates', () => {
    expect(pickSnmpAgent([], '10.0.0.1')).toBeNull();
  });

  it('is independent of input order', () => {
    const rows = [
      candidate({ deviceId: 'a', deviceRole: 'server', enrolledAt: NEW }),
      candidate({ deviceId: 'b', addresses: ['10.0.0.5'] }),
      candidate({ deviceId: 'c', deviceRole: 'server', enrolledAt: OLD }),
    ];
    const expected = ['b', 'c', 'a'];

    expect(order(rankSnmpAgentCandidates(rows, '10.0.0.1'))).toEqual(expected);
    expect(order(rankSnmpAgentCandidates([...rows].reverse(), '10.0.0.1'))).toEqual(expected);
  });
});

describe('buildSnmpAgentCandidates (#8950)', () => {
  it('merges device rows from both queries and collects addresses per device', () => {
    const built = buildSnmpAgentCandidates(
      [
        { deviceId: 'a', agentId: 'agent-a', deviceRole: 'server', enrolledAt: OLD },
        { deviceId: 'b', agentId: 'agent-b', deviceRole: 'workstation', enrolledAt: NEW },
      ],
      [
        { deviceId: 'b', agentId: 'agent-b', deviceRole: 'workstation', enrolledAt: NEW, ipAddress: '10.0.0.5' },
        { deviceId: 'b', agentId: 'agent-b', deviceRole: 'workstation', enrolledAt: NEW, ipAddress: '10.0.0.6' },
        { deviceId: 'c', agentId: 'agent-c', deviceRole: 'workstation', enrolledAt: MID, ipAddress: '10.0.0.7' },
      ],
    );

    expect(built).toEqual([
      { deviceId: 'a', agentId: 'agent-a', deviceRole: 'server', enrolledAt: OLD, addresses: [] },
      { deviceId: 'b', agentId: 'agent-b', deviceRole: 'workstation', enrolledAt: NEW, addresses: ['10.0.0.5', '10.0.0.6'] },
      { deviceId: 'c', agentId: 'agent-c', deviceRole: 'workstation', enrolledAt: MID, addresses: ['10.0.0.7'] },
    ]);
  });
});
