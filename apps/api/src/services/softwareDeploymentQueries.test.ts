/**
 * #13183 — `GET /software/deployments` rows carry the fleet request id that
 * joins them (`requestId: string | null`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectQueue } = vi.hoisted(() => ({ selectQueue: [] as unknown[][] }));

function chain(rows: unknown[]): any {
  const p: any = Promise.resolve(rows);
  for (const m of ['from', 'where', 'limit', 'offset', 'orderBy', 'groupBy', 'innerJoin', 'leftJoin']) p[m] = () => p;
  return p;
}

vi.mock('../db', () => ({
  db: { select: vi.fn(() => chain(selectQueue.shift() ?? [])) },
}));

import { listSoftwareDeployments } from './softwareDeploymentQueries';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

beforeEach(() => {
  selectQueue.length = 0;
});

describe('listSoftwareDeployments', () => {
  it('a row carries requestId, and null for a deployment no fleet request made', async () => {
    selectQueue.push(
      // the page: one fleet row, one row read as a driver without the column would return it
      [
        { id: 'dep-1', orgId: ORG, name: 'Fleet', requestId: 'req-1', createdAt: new Date() },
        { id: 'dep-2', orgId: ORG, name: 'Plain', createdAt: new Date() },
      ],
      [{ count: 2 }],
      // status rows
      [],
    );

    const result = await listSoftwareDeployments({
      auth: {} as never,
      permissions: undefined,
      orgId: ORG,
      page: 1,
      limit: 25,
    });

    expect(result.data.map((row) => [row.id, row.requestId])).toEqual([
      ['dep-1', 'req-1'],
      ['dep-2', null],
    ]);
  });
});
