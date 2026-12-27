// The reads of a long list, without drawing hundreds of rows. What the page
// makes of them is tested in FindingsFeed.test.tsx.
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetFinding, FleetFindingFilters } from '@/services/fleetFindings';

const { listFindingsMock } = vi.hoisted(() => ({ listFindingsMock: vi.fn() }));
vi.mock('@/services/fleetFindings', () => ({ listFindings: listFindingsMock }));

import { useFindingsList } from './useFindingsList';

const findings = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `f${i}`, status: 'open' }) as FleetFinding);
const args = (view: string) => ({ view, query: { statuses: ['open' as const], semanticKey: view } as never, canRead: true });

let server: FleetFinding[];
/** The requests that wait for an answer; each answers with the list as it is then. */
let waiting: Array<{ query: FleetFindingFilters; answer(): Promise<void>; fail(): Promise<void> }>;

beforeEach(() => {
  server = findings(700);
  waiting = [];
  listFindingsMock.mockReset();
  listFindingsMock.mockImplementation(async ({ offset = 0, limit = 0 }: FleetFindingFilters) =>
    ({ findings: server.slice(offset, offset + limit), total: server.length }));
});

/** The list with all 700 loaded and a refresh on its way, answered by hand. */
async function refreshing() {
  const hook = renderHook((props) => useFindingsList(props), { initialProps: args('one') });
  for (let shown = 50; shown <= 700; shown += 50) {
    await waitFor(() => expect(hook.result.current.rows).toHaveLength(shown));
    if (shown < 700) act(() => hook.result.current.loadMore());
  }
  listFindingsMock.mockReset();
  listFindingsMock.mockImplementation((query: FleetFindingFilters) => new Promise((resolve, reject) => {
    const { offset = 0, limit = 0 } = query;
    waiting.push({
      query,
      answer: () => act(async () => { resolve({ findings: server.slice(offset, offset + limit), total: server.length }); }),
      fail: () => act(async () => { reject(new TypeError('Failed to fetch')); }),
    });
  }));
  act(() => hook.result.current.reload());
  await act(async () => {});
  return hook;
}

describe('a refresh of a long list', () => {
  it('sends at most five requests at a time, and all of them in the end', async () => {
    const { result } = await refreshing();
    expect(waiting).toHaveLength(5);
    await waiting[0]!.answer();
    expect(waiting).toHaveLength(6);
    for (const request of waiting.slice(1)) await request.answer();
    await waiting[6]!.answer();
    expect(waiting.map((r) => r.query.offset)).toEqual([0, 100, 200, 300, 400, 500, 600]);
    expect(result.current.rows).toHaveLength(700);
    expect(result.current.reading).toBe(false);
  });

  it('sends no further request for a list that is no longer shown', async () => {
    const { result, rerender } = await refreshing();
    rerender(args('two'));
    await act(async () => {});
    for (const request of waiting.slice(0, 5)) await request.answer();
    const forTwo = waiting.slice(5);
    expect(forTwo.map((r) => r.query)).toEqual([expect.objectContaining({ semanticKey: 'two', offset: 0, limit: 50 })]);
    await forTwo[0]!.answer();
    expect(result.current.rows).toHaveLength(50);
  });

  it('sends no further request after one of them failed', async () => {
    const { result } = await refreshing();
    await waiting[0]!.fail();
    expect(result.current.error).not.toBeNull();
    for (const request of waiting.slice(1, 5)) await request.answer();
    expect(waiting).toHaveLength(5);
    expect(result.current.rows).toHaveLength(700);
  });

  it('shows a finding once that moved to the next page between two requests', async () => {
    const { result } = await refreshing();
    await waiting[0]!.answer();
    server = [{ id: 'new', status: 'open' } as FleetFinding, ...server.slice(0, 699)];
    for (let i = 1; i < waiting.length; i += 1) await waiting[i]!.answer();
    const ids = result.current.rows!.map((f) => f.id);
    expect(ids).toHaveLength(699);
    expect(new Set(ids).size).toBe(699);
  });
});
