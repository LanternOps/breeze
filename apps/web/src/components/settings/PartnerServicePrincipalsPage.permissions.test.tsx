/**
 * Who is offered what on the service principals page: every write route asks for
 * organizations:write and full partner access. And a key of a disabled
 * principal: neither Issue nor Rotate can succeed, and both say so.
 */
import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PartnerServicePrincipalsPage from './PartnerServicePrincipalsPage';
import { useAuthStore } from '@/stores/auth';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const key = { id: 'k1', name: 'Production', keyPrefix: 'brz_sp_abc', status: 'active', expiresAt: null, rateLimit: 1200, lastUsedAt: null };
const principal = (id: string, status: string) => ({
  id, name: `Principal ${id}`, description: null, status, scopes: ['devices:read'], expiresAt: null, sourceCidrs: [],
  owner: { id: 'u-1', name: 'Pat Owner' }, keys: [{ ...key, id: `${id}-k` }],
});
const signIn = (permissions: readonly string[] | undefined, canManagePartnerWide?: boolean) => useAuthStore.setState({
  user: { id: 'u-1', canManagePartnerWide, permissions: permissions?.map((k) => ({ resource: k.split(':')[0], action: k.split(':')[1] })) } as never,
});
const show = async () => {
  render(<PartnerServicePrincipalsPage />);
  await screen.findByText('Principal on');
};
const WRITES = [
  'create-principal', 'edit-principal-on', 'disable-principal-on', 'issue-key-on', 'rotate-key-on-k', 'revoke-key-on-k',
  'edit-principal-off', 'enable-principal-off', 'issue-key-off', 'rotate-key-off-k', 'revoke-key-off-k',
];
const WRITE = ['organizations:read', 'organizations:write'];

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [principal('on', 'active'), principal('off', 'disabled')] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
});

describe('service principals: who is offered what', () => {
  it.each([
    ['organizations:write', WRITE, true, true],
    ['organizations:write, without full partner access', WRITE, false, false],
    ['the read permission alone', ['organizations:read'], true, false],
    ['permissions not loaded yet', undefined, undefined, false],
  ] as const)('%s', async (_name, permissions, full, offered) => {
    signIn(permissions, full);
    await show();
    for (const id of WRITES) expect(screen.queryByTestId(id) !== null, id).toBe(offered);
    // The principals and their keys stay readable.
    expect(screen.getByTestId('principal-status-off')).toBeInTheDocument();
    expect(screen.getAllByText('Production')).toHaveLength(2);
    expect(screen.queryAllByRole('columnheader', { name: 'Actions' })).toHaveLength(offered ? 2 : 0);
  });

  it('Rotate of a key of a disabled principal is off, with the reason that Issue key has; Revoke stays', async () => {
    signIn(WRITE, true);
    await show();
    const reason = 'This service principal is disabled. It has to be enabled first.';
    for (const id of ['issue-key-off', 'rotate-key-off-k']) {
      expect(screen.getByTestId(id), id).toBeDisabled();
      expect(screen.getByTestId(id).parentElement, id).toHaveAttribute('title', reason);
    }
    expect(screen.getByTestId('revoke-key-off-k')).toBeEnabled();
    expect(screen.getByTestId('rotate-key-on-k')).toBeEnabled();
  });
});
