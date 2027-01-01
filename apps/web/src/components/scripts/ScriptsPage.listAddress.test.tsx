/** What the scripts list leaves behind for the way back from a script. */
import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('./ScriptList', () => ({ default: () => <div>list</div> }));

import ScriptsPage from './ScriptsPage';
import { listAddress } from '@/lib/listAddress';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

beforeEach(() => {
  window.sessionStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: 'o1' });
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 's1', name: 'Cleanup' }], pagination: { total: 1 } })));
});

it.each([
  ['its filter, order and page', '#q=clean&sort=name.desc&page=2', '/scripts#q=clean&sort=name.desc&page=2'],
  ['not a dialog that was open over it', '#q=clean&open=export', '/scripts#q=clean'],
])('is the list with %s', async (_what, hash, address) => {
  window.history.replaceState(null, '', `/scripts${hash}`);
  render(<ScriptsPage />);
  await screen.findByText('list');
  await act(async () => {});
  expect(listAddress('scripts')).toBe(address);
});
