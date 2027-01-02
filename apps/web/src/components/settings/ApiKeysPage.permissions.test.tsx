/**
 * Who is offered what on the API keys page: create, edit, rotate and revoke ask
 * for organizations:write, reading for organizations:read.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ApiKeysPage from './ApiKeysPage';
import { useAuthStore } from '@/stores/auth';
import { openMenu } from './settingsListTestKit';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

vi.mock('../shared/ResponsiveTable', async (orig) => ({...(await orig<typeof import('../shared/ResponsiveTable')>()), ResponsiveTable: ({ table }: { table: ReactNode }) => table }));

const KEY = {
  id: 'key-1', name: 'CI deploy key', keyPrefix: 'brz_abc', scopes: ['ai:read'], status: 'active',
  createdAt: '2026-09-01T00:00:00.000Z', lastUsedAt: null, expiresAt: null, mcpToolListMode: null, mcpToolListModeEffective: 'full',
};
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const serve = (rows: unknown[]) => fetchMock.mockImplementation(async () => json({ data: rows, pagination: { page: 1, limit: 20, total: rows.length } }));
const signIn = (permissions: readonly string[] | undefined) => useAuthStore.setState({
  user: { id: 'u-1', permissions: permissions?.map((key) => ({ resource: key.split(':')[0], action: key.split(':')[1] })) } as never,
});
const CASES = [
  ['organizations:write', ['organizations:read', 'organizations:write'], true],
  ['the read permission alone', ['organizations:read'], false],
  ['permissions not loaded yet', undefined, false],
] as const;

beforeEach(() => { fetchMock.mockReset(); });

describe('API keys: who is offered what', () => {
  it.each(CASES)('%s', async (_name, permissions, offered) => {
    signIn(permissions);
    serve([KEY]);
    render(<ApiKeysPage />);
    const row = within((await screen.findByText('CI deploy key')).closest('tr')!);
    expect(screen.queryByRole('button', { name: 'Create Key' }) !== null).toBe(offered);
    expect(row.queryByTestId('api-keys-menu-key-1') !== null).toBe(offered);
    if (offered) {
      openMenu('api-keys-menu-key-1');
      expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Rotate', 'Revoke']);
    }
    // Reading the key is for everybody who sees the row; changing it is not.
    fireEvent.click(row.getByTestId('api-keys-inline-view-key-1'));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('brz_abc...')).toBeInTheDocument();
    expect(dialog.queryByTestId('api-key-tool-list-save') !== null).toBe(offered);
    const fields = dialog.getAllByRole('combobox');
    for (const field of fields) {
      if (offered) expect(field).toBeEnabled(); else expect(field).toBeDisabled();
    }
  });

  it.each(CASES)('an empty list asks for a first key only of a person who may create one: %s', async (_name, permissions, offered) => {
    signIn(permissions);
    serve([]);
    render(<ApiKeysPage />);
    await screen.findByText('No API keys found');
    expect(screen.queryByText('Create your first API key to get started.') !== null).toBe(offered);
  });
});
