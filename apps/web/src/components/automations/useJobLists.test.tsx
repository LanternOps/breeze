import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
import { useJobLists } from './useJobLists';
import { fetchWithAuth } from '../../stores/auth';

const json = (body: unknown) => new Response(JSON.stringify(body));

beforeEach(() => vi.clearAllMocks());

it('never offers a late list of one organization for another', async () => {
  let late!: () => void;
  const wait = new Promise<void>((resolve) => { late = resolve; });
  vi.mocked(fetchWithAuth).mockImplementation(async (input, init) => {
    const org = init?.orgIdOverride;
    if (!String(input).startsWith('/scripts?')) return json({ data: [], pagination: { total: 0 } });
    if (org === 'org-a') await wait;
    return json({ data: [{ id: `s-${org}`, name: `Script of ${org}` }], pagination: { total: 1 } });
  });
  const { result, rerender } = renderHook(({ org }) => useJobLists(org), { initialProps: { org: 'org-a' } });
  rerender({ org: 'org-b' });
  await waitFor(() => expect(result.current.scripts.map((s) => s.id)).toEqual(['s-org-b']));
  await act(async () => { late(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(result.current.scripts.map((s) => s.id)).toEqual(['s-org-b']);
  expect(result.current.paged.scripts.status).toBe('success');
  expect(fetchWithAuth).toHaveBeenCalledWith('/scripts?page=1&limit=100&includeContent=false', { orgIdOverride: 'org-b' });
});
