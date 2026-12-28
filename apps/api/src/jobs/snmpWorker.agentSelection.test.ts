/**
 * #8950 (interim): the SNMP poll no longer takes `.limit(1)` of an unordered
 * eligible-agent set. It loads a server-first candidate list plus the agents
 * that have an interface on the target's private /24, and lets
 * `pickSnmpAgent` choose. These tests pin two things:
 *
 *   1. the choice — an on-subnet agent beats an off-LAN server, and a public
 *      target skips the subnet read and goes server-first;
 *   2. tenancy — both reads carry exactly the org / site / non-ephemeral /
 *      not-parked / online scope the single read had before. The WHERE clauses
 *      are rendered with the real schema so a dropped predicate shows up.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The dispatch handlers re-read the tenant before sending; these tests run an
// active tenant.
vi.mock('../services/tenantStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/tenantStatus')>()),
  getAgentTenantState: vi.fn(async () => 'active'),
}));
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DispatchOutcome } from '../services/agentCommandRelay';

const { mockDb, agentRelayMock } = vi.hoisted(() => ({
  mockDb: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
  agentRelayMock: {
    isAgentConnectedAnywhere: vi.fn(async () => true),
    dispatchCommandToAgent: vi.fn(async (): Promise<DispatchOutcome> => ({ status: 'sent', via: 'local' })),
  },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = vi.fn(async () => null);
    add = vi.fn(async () => ({ id: 'job-1' }));
    close = vi.fn(async () => undefined);
  },
  Worker: class {
    close = vi.fn();
    on = vi.fn();
  },
  Job: class {},
}));

vi.mock('../db', () => ({
  db: mockDb,
  withSystemDbAccessContext: async (fn: () => unknown) => fn(),
  assertOutsideHeldDbContext: vi.fn(),
}));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
}));

vi.mock('../services/agentCommandRelay', () => ({
  isAgentConnectedAnywhere: agentRelayMock.isAgentConnectedAnywhere,
  dispatchCommandToAgent: agentRelayMock.dispatchCommandToAgent,
}));

vi.mock('../services/snmpSecrets', () => ({
  decryptSnmpSecret: vi.fn((v: string | null) => v),
}));

vi.mock('./workerObservability', () => ({
  attachWorkerObservability: vi.fn(),
}));

import { __testables, shutdownSnmpWorker } from './snmpWorker';

const { processPollDevice } = __testables;

const ORG = '11111111-1111-1111-1111-111111111111';
const DEVICE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ASSET_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const SITE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

const dialect = new PgDialect();

/** One recorded `db.select()` chain: which builder methods ran, with what. */
interface RecordedChain {
  calls: Record<string, unknown[][]>;
}
const chains: RecordedChain[] = [];

/**
 * A chain that accepts any builder order and resolves to `rows` at its
 * terminal call (`limit` or `for`). Every call is recorded for assertions.
 */
function chain(rows: unknown[]) {
  const recorded: RecordedChain = { calls: {} };
  chains.push(recorded);
  const record = (name: string, args: unknown[]) => {
    (recorded.calls[name] ??= []).push(args);
  };
  const builder: Record<string, (...args: unknown[]) => unknown> = {};
  for (const name of ['from', 'innerJoin', 'where', 'orderBy']) {
    builder[name] = (...args: unknown[]) => {
      record(name, args);
      return builder;
    };
  }
  for (const name of ['limit', 'for']) {
    builder[name] = (...args: unknown[]) => {
      record(name, args);
      return Promise.resolve(rows);
    };
  }
  return builder;
}

function snmpRow(ipAddress: string, assetId: string | null = ASSET_ID) {
  return {
    id: DEVICE_ID,
    orgId: ORG,
    assetId,
    templateId: 'template-1',
    ipAddress,
    port: 161,
    snmpVersion: 'v2c',
    community: 'public',
    username: null,
    authProtocol: null,
    authPassword: null,
    privProtocol: null,
    privPassword: null,
    pollSeq: 0,
  };
}

const OLD = new Date('2024-01-01T00:00:00Z');
const NEW = new Date('2026-01-01T00:00:00Z');
const DMZ_SERVER = { deviceId: 'd-1', agentId: 'agent-dmz-server', deviceRole: 'server', enrolledAt: OLD };
const LAN_WORKSTATION = { deviceId: 'd-2', agentId: 'agent-lan-ws', deviceRole: 'workstation', enrolledAt: NEW };

/** device → template → [asset] → candidate list → [on-/24 address rows]. */
function wire(opts: {
  target: string;
  assetBound?: boolean;
  candidates: unknown[];
  addressRows?: unknown[];
}) {
  mockDb.select.mockImplementationOnce(() => chain([snmpRow(opts.target, opts.assetBound === false ? null : ASSET_ID)]));
  mockDb.select.mockImplementationOnce(() => chain([{ oids: [{ oid: '1.3.6.1.2.1.1.3.0' }] }]));
  if (opts.assetBound !== false) mockDb.select.mockImplementationOnce(() => chain([{ siteId: SITE }]));
  mockDb.select.mockImplementationOnce(() => chain(opts.candidates));
  if (opts.addressRows) mockDb.select.mockImplementationOnce(() => chain(opts.addressRows!));
}

const where = (c: RecordedChain | undefined) => dialect.sqlToQuery(c!.calls.where![0]![0] as never);

/** The two agent reads are the chains after device, template and (if bound) asset. */
function agentChains(assetBound = true) {
  const first = assetBound ? 3 : 2;
  return { candidates: chains[first], addresses: chains[first + 1] };
}

describe('snmpWorker agent selection (#8950)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    chains.length = 0;
    mockDb.select.mockReset();
    mockDb.update.mockReset();
    mockDb.update.mockImplementation(() => ({ set: () => ({ where: async () => undefined }) }));
    agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(true);
    agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'sent', via: 'local' });
    await shutdownSnmpWorker();
  });

  it('polls a private target from an agent on its /24, not from an off-LAN server', async () => {
    wire({
      target: '192.168.10.5',
      candidates: [DMZ_SERVER, LAN_WORKSTATION],
      addressRows: [{ ...LAN_WORKSTATION, ipAddress: '192.168.10.40' }],
    });

    const result = await processPollDevice({ type: 'poll-device', deviceId: DEVICE_ID, orgId: ORG });

    expect(result).toEqual({ dispatched: true, agentId: 'agent-lan-ws' });
    expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledWith('agent-lan-ws', expect.anything(), expect.anything());
  });

  it('orders the candidate read server-first and bounds it', async () => {
    wire({ target: '192.168.10.5', candidates: [DMZ_SERVER], addressRows: [] });

    await processPollDevice({ type: 'poll-device', deviceId: DEVICE_ID, orgId: ORG });

    const { candidates } = agentChains();
    const orderBy = candidates!.calls.orderBy![0]!.map((o) => dialect.sqlToQuery(o as never).sql);
    expect(orderBy).toEqual([
      // Server rows sort to 0, so they lead the bounded list.
      'case when "devices"."device_role" = \'server\' then 0 else 1 end',
      '"devices"."enrolled_at" asc',
      '"devices"."id" asc',
    ]);
    expect(candidates!.calls.limit![0]![0]).toBe(20);
  });

  it('reads on-subnet addresses with the target /24 and exactly the candidate scope', async () => {
    wire({ target: '192.168.10.5', candidates: [DMZ_SERVER], addressRows: [] });

    await processPollDevice({ type: 'poll-device', deviceId: DEVICE_ID, orgId: ORG });

    const { candidates, addresses } = agentChains();
    const candidateWhere = where(candidates);
    const addressWhere = where(addresses);

    // Same tenant scope as before #8950: org, non-ephemeral, not parked,
    // online, and the asset's current site.
    expect(candidateWhere.sql).toContain('"devices"."org_id" = $1');
    expect(candidateWhere.sql).toContain('"devices"."is_ephemeral" = $2');
    expect(candidateWhere.sql).toContain('"devices"."status" = ');
    expect(candidateWhere.sql).toContain('"devices"."site_id" = ');
    expect(candidateWhere.sql).toContain(
      'NOT EXISTS (SELECT 1 FROM organizations parked_org WHERE parked_org.id = "devices"."org_id" AND parked_org.type = \'unassigned_pool\')',
    );
    expect(candidateWhere.sql).toContain('"devices"."agent_id" is not null');
    expect(candidateWhere.params).toEqual(expect.arrayContaining([ORG, false, 'online', SITE]));

    // The address read is the candidate scope AND the /24 match — nothing wider.
    expect(addressWhere.sql).toContain(candidateWhere.sql);
    expect(addressWhere.params.slice(0, candidateWhere.params.length)).toEqual(candidateWhere.params);
    expect(addressWhere.sql).toContain('"device_network"."ip_address" like ');
    expect(addressWhere.params.at(-1)).toBe('192.168.10.%');
    expect(dialect.sqlToQuery(addresses!.calls.innerJoin![0]![1] as never).sql)
      .toBe('"device_network"."device_id" = "devices"."id"');

    // Same order as the candidate read (so truncation only drops lower-ranked
    // agents) and bounded.
    const render = (c: RecordedChain) => c.calls.orderBy![0]!.map((o) => dialect.sqlToQuery(o as never).sql);
    expect(render(addresses!)).toEqual(render(candidates!));
    expect(addresses!.calls.limit![0]![0]).toBe(500);
  });

  it.each([
    ['a public IPv4 target', '8.8.8.8'],
    ['an IPv6 target', 'fd00::5'],
    ['a hostname target', 'ups.lan'],
  ])('skips the subnet read for %s and polls from a server first', async (_label, target) => {
    wire({ target, candidates: [LAN_WORKSTATION, DMZ_SERVER] });

    const result = await processPollDevice({ type: 'poll-device', deviceId: DEVICE_ID, orgId: ORG });

    expect(result).toEqual({ dispatched: true, agentId: 'agent-dmz-server' });
    // device, template, asset, candidates — no fifth (address) read.
    expect(mockDb.select).toHaveBeenCalledTimes(4);
  });

  it('keeps legacy non-asset rows org-wide (no site predicate) and still ranks them', async () => {
    wire({
      target: '10.0.0.1',
      assetBound: false,
      candidates: [DMZ_SERVER, LAN_WORKSTATION],
      addressRows: [{ ...LAN_WORKSTATION, ipAddress: '10.0.0.9' }],
    });

    const result = await processPollDevice({ type: 'poll-device', deviceId: DEVICE_ID, orgId: ORG });

    expect(result).toEqual({ dispatched: true, agentId: 'agent-lan-ws' });
    const { candidates, addresses } = agentChains(false);
    expect(where(candidates).sql).not.toContain('"devices"."site_id"');
    expect(where(candidates).params).toContain(ORG);
    expect(where(addresses).sql).not.toContain('"devices"."site_id"');
  });

  it('reports no agent when the scoped candidate list is empty', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    wire({ target: '10.0.0.1', candidates: [], addressRows: [] });

    const result = await processPollDevice({ type: 'poll-device', deviceId: DEVICE_ID, orgId: ORG });

    expect(result).toEqual({ dispatched: false, agentId: null });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
