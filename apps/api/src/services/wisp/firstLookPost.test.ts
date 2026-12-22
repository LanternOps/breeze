import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Concern } from '@breeze/shared';

/**
 * services/wisp/firstLook.ts `postFirstLookIfDone` — what the first-look post
 * is filled with once the batch has settled (#10402). The wording itself is
 * firstLook.test.ts; the run counts, the dedupe and the sweep need real SQL
 * (__tests__/integration/wispFirstLook.integration.test.ts).
 */
const h = vi.hoisted(() => ({
  selects: [] as unknown[][],
  listConcernsForCeiling: vi.fn(),
  resolveEntity: vi.fn(),
  notifyUser: vi.fn(),
}));

vi.mock('../../db', () => {
  const select = () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit', 'orderBy']) chain[m] = () => chain;
    chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(h.selects.shift() ?? []).then(res, rej);
    return chain;
  };
  const run = (fn: () => unknown) => fn();
  return { db: { select, selectDistinct: select }, runOutsideDbContext: run, withSystemDbAccessContext: run };
});
vi.mock('../../config/env', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), wispEnabled: () => true }));
vi.mock('./assessableOrgs', () => ({ assessableOrgIds: () => new Set(['org-1']) }));
vi.mock('./concerns', () => ({ listConcernsForCeiling: (...a: unknown[]) => h.listConcernsForCeiling(...a) }));
vi.mock('./entityRefs', () => ({
  createEntityResolver: () => h.resolveEntity,
  isResolveFailure: (r: object) => 'reason' in r,
}));
vi.mock('./grantAuthority', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./grantAuthority')>()),
  resolveGrantCeiling: async () => ({ grantId: 'g1', orgIds: new Set(['org-1']) }),
}));
vi.mock('./notifyUser', () => ({ firstLookDedupeKey: (g: string) => `wisp.first_look:${g}`, notifyUser: (...a: unknown[]) => h.notifyUser(...a) }));
vi.mock('./readiness', () => ({ readinessInventory: async () => [] }));
vi.mock('./threads', () => ({ getOrCreateThread: async () => ({ id: 't1' }) }));
vi.mock('./wake', () => ({
  loadLivePartnerOrgs: async () => [{ id: 'org-1', name: 'Northwind' }],
  onboardingBatch: (orgs: unknown[]) => orgs,
  WISP_WAKE_TICK_INTERVAL_MS: 300_000,
}));

import { postFirstLookIfDone } from './firstLook';

const NOW = new Date('2026-12-21T10:00:00.000Z');
const concern = (id: string, over: Partial<Concern> = {}): Concern => ({
  id, orgId: 'org-1', subject: { kind: 'device', id: `device-${id}` }, summary: `${id}.`, severity: 'high', status: 'open',
  evidence: {}, childConcernIds: [], updatedAt: '2026-12-21T08:00:00.000Z', ...over,
} as Concern);

beforeEach(() => {
  h.selects.length = 0;
  h.selects.push(
    [{ id: 'g1', partnerId: 'p1', grantorUserId: 'u1', status: 'active', currentRevisionId: 'r1', createdAt: NOW, floorTickMinutes: 30, lastFloorTickAt: null }],
    [], // no first look yet
    [{ orgId: 'org-1', status: 'completed', errorCode: null }],
  );
  h.listConcernsForCeiling.mockReset();
  h.resolveEntity.mockReset().mockImplementation(async (ref: { id: string }) => ({ label: `PC-${ref.id}` }));
  h.notifyUser.mockReset().mockResolvedValue({ inApp: true, pushed: 0, suppressed: null });
});

describe('postFirstLookIfDone', () => {
  it('opens with the open high and medium concerns by name, worst first, and is never pushed', async () => {
    h.listConcernsForCeiling.mockResolvedValue([
      concern('Two patches failed', { severity: 'medium' }),
      concern('Disk is 94% full'),
      concern('Dana is still waiting for a reply', { severity: 'medium', subject: { kind: 'ticket', id: 'tk-1' }, updatedAt: '2026-12-21T07:00:00.000Z' }),
      concern('Battery is worn', { severity: 'low' }),
    ]);
    await expect(postFirstLookIfDone('g1', NOW)).resolves.toEqual({ posted: true, variant: 'first_look' });
    const sent = h.notifyUser.mock.calls[0]![0];
    expect(sent).toMatchObject({ kind: 'first_look', threadId: 't1', grantId: 'g1', push: false, title: 'First look: 3 things stood out' });
    expect(sent.body).toBe([
      'What stood out:\n• PC-device-Disk is 94% full: Disk is 94% full\n• PC-device-Two patches failed: Two patches failed\n• Dana is still waiting for a reply',
      'I looked at your 1 organization.',
      'Open concerns: 1 high, 2 medium, 1 low.',
    ].join('\n\n'));
    expect(h.resolveEntity).toHaveBeenCalledTimes(2);
  });

  it('nothing that stands out keeps the plain coverage post', async () => {
    h.listConcernsForCeiling.mockResolvedValue([concern('Battery is worn', { severity: 'low' })]);
    await postFirstLookIfDone('g1', NOW);
    const sent = h.notifyUser.mock.calls[0]![0];
    expect(sent.title).toBe('First look done: 1 of 1 organization');
    expect(sent.body).toBe('I looked at your 1 organization.\n\nOpen concerns: 1 low.');
    expect(h.resolveEntity).not.toHaveBeenCalled();
  });
});
