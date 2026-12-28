import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Which device a network change alert is attributed to (and linked on the
// change event): the exact-link strategies only accept a device, and an
// asset, of the event's own site. Every read finds nothing here, so all the
// strategies run and their conditions are captured.
const { reads } = vi.hoisted(() => ({
  reads: [] as Array<{ joins: unknown[]; where: unknown }>,
}));

vi.mock('../db', () => {
  const select = vi.fn(() => {
    const read: { joins: unknown[]; where: unknown } = { joins: [], where: undefined };
    reads.push(read);
    const chain: Record<string, unknown> = {
      from: () => chain,
      innerJoin: (_table: unknown, on: unknown) => { read.joins.push(on); return chain; },
      where: (condition: unknown) => { read.where = condition; return chain; },
      orderBy: () => chain,
      limit: () => Promise.resolve([]),
    };
    return chain;
  });
  return {
    db: { select, update: vi.fn(() => ({ set: () => ({ where: async () => undefined }) })) },
    withDbTransactionIfHeld: <T>(fn: () => T) => fn(),
  };
});
vi.mock('./alertService', () => ({ createSourcedAlert: vi.fn(async () => null) }));

import { createNetworkChangeAlert } from './networkBaseline';

const dialect = new PgDialect();
const render = (fragment: unknown) => dialect.sqlToQuery(fragment as SQL);

const EVENT = {
  id: 'change-1',
  orgId: 'org-1',
  siteId: 'site-a',
  baselineId: 'baseline-1',
  linkedDeviceId: 'device-of-site-b',
  ipAddress: '10.0.0.5',
  macAddress: 'aa:bb:cc:00:00:05',
  hostname: null,
  assetType: 'printer',
  eventType: 'new_device',
  currentState: {},
  previousState: {},
  detectedAt: new Date('2026-03-04T05:06:07.000Z'),
} as never;

describe('network change alert device attribution', () => {
  beforeEach(() => {
    reads.length = 0;
  });

  it('accepts an event-linked or exact-IP asset device only at the event\'s own site', async () => {
    await createNetworkChangeAlert('new_device', EVENT, { alertSettings: { newDevice: true } });

    // Strategy 1: the event's stored link.
    const eventLink = render(reads[0]!.where);
    expect(eventLink.sql).toContain('"devices"."site_id"');
    expect(eventLink.params).toContain('site-a');

    // Strategy 2: a discovered asset with the same IP, and its linked device.
    const assetMatch = reads[1]!;
    const assetSql = [render(assetMatch.where), ...assetMatch.joins.map(render)];
    expect(assetSql.some((q) => q.sql.includes('"discovered_assets"."site_id"') && q.params.includes('site-a'))).toBe(true);
    expect(assetSql.some((q) => q.sql.includes('"devices"."site_id"') && q.params.includes('site-a'))).toBe(true);
  });
});
