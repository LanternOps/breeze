import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';

const claims = vi.hoisted(() => ({ current: { status: 'unresolved' } as object }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => claims.current,
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import ScriptList, { type Script } from './ScriptList';

const row = (id: string, name: string): Script => ({
  id, name, language: 'bash', category: 'maintenance', osTypes: ['linux'],
  createdAt: '2026-02-09T10:00:00.000Z', updatedAt: '2026-02-09T10:00:00.000Z',
});
const ROWS = [row('s1', 'Disk cleanup'), row('s2', 'Log rotation')];
const grant = (action: string) => ({ resource: 'scripts', action });

const draw = async (permissions: readonly object[] | undefined, scripts = ROWS, user: object = {}) => {
  useAuthStore.setState({ user: { permissions, ...user } as never });
  render(<ScriptList scripts={scripts} onDuplicate={vi.fn()} onDelete={vi.fn()} />);
  const table = within(await screen.findByTestId('script-table'));
  expect(table.getByText('Disk cleanup')).toBeInTheDocument();
  expect(table.getByText('Log rotation')).toBeInTheDocument();
  return table;
};

beforeEach(() => {
  claims.current = { status: 'unresolved' };
  window.localStorage.clear();
  window.history.replaceState(null, '', '/scripts');
});

// PUT /scripts/:id and POST /scripts/:id/clone require scripts.write, DELETE
// requires scripts.delete, and POST /scripts/bulk the one its action needs.
describe('ScriptList offers the actions a person may use', () => {
  it.each([
    ['read, write and delete', [grant('read'), grant('write'), grant('delete')], ['edit', 'duplicate', 'delete'], ['changeCategory', 'bulkDelete']],
    ['read and write', [grant('read'), grant('write')], ['edit', 'duplicate'], ['changeCategory']],
    ['read and delete', [grant('read'), grant('delete')], ['delete'], ['bulkDelete']],
    ['read alone', [grant('read')], [], []],
    ['permissions still loading', undefined, [], []],
  ] as const)('%s', async (_name, permissions, rowActions, bulkActions) => {
    const table = await draw(permissions);

    const menu = table.queryByTestId('script-menu-s1');
    // Everyone who may read the scripts can open their runs.
    expect(menu !== null).toBe(permissions !== undefined);
    if (menu) {
      fireEvent.click(menu);
      expect(screen.getByTestId('script-action-runs-s1')).toBeInTheDocument();
    }
    expect(['edit', 'duplicate', 'delete'].filter((id) => screen.queryByTestId(`script-action-${id}-s1`))).toEqual(rowActions);

    const tick = table.queryByTestId('script-table-select-s1');
    expect(tick !== null).toBe(bulkActions.length > 0);
    if (tick) fireEvent.click(tick);
    expect(['changeCategory', 'bulkDelete'].filter((id) => screen.queryByTestId(`script-bulk-action-${id}`))).toEqual(bulkActions);
  });

  it('a person who may only read still opens a script', async () => {
    const table = await draw([grant('read')]);
    expect(table.getByTestId('script-name-s2')).toHaveAttribute('href', '/scripts/s2');
  });
});

// PUT and DELETE /scripts/:id and POST /scripts/bulk ask the owner too (`authorizeScriptWrite`).
describe('ScriptList offers changes only for scripts the person may change', () => {
  const ALL = [grant('*')];
  const own = { ...ROWS[0]!, orgId: 'o1', partnerId: 'p1' };
  const provider = { ...ROWS[1]!, orgId: null, partnerId: 'p1' };
  const builtIn = { ...ROWS[1]!, orgId: null, partnerId: null, isSystem: true };
  const session = (scope: string) => { claims.current = { status: 'resolved', claims: { scope, orgId: null, partnerId: 'p1' } }; };
  const inMenu = (table: Awaited<ReturnType<typeof draw>>, id: string) => {
    fireEvent.click(table.getByTestId(`script-menu-${id}`));
    return ['edit', 'duplicate', 'delete'].filter((action) => screen.queryByTestId(`script-action-${action}-${id}`));
  };
  const LOCKED = [
    ['an organization admin, a script of the provider', 'organization', provider, {}, 'View only. Your service provider shares this script with your organization, so only they can change it.'],
    ['an organization admin, a built-in script', 'organization', builtIn, {}, 'System scripts are read-only'],
    ['a technician of selected organizations, a script of all', 'partner', provider, { canManagePartnerWide: false }, 'This script applies to all your organizations. Editing it requires full partner org access.'],
    ['a partner admin, a built-in script', 'partner', builtIn, { canManagePartnerWide: true }, 'System scripts are read-only'],
  ] as const;

  it.each(LOCKED)('%s: no Edit and no Delete in its menu', async (_who, scope, script, user) => {
    session(scope);
    expect(inMenu(await draw(ALL, [own, script], user), 's2')).toEqual(['duplicate']);
  });

  // Change category and Delete are all that the bar offers, and the server refuses both.
  it.each(LOCKED)('%s: cannot be ticked, says why, and "all" leaves it out', async (_who, scope, script, user, reason) => {
    session(scope);
    const table = await draw(ALL, [own, script], user);
    const tick = table.getByTestId('script-table-select-s2');
    expect(tick).toBeDisabled();
    expect(tick).toHaveAccessibleDescription(reason);
    expect(screen.queryByTestId('script-bulk-action-bulkDelete')).toBeNull();
    fireEvent.click(table.getByRole('checkbox', { name: 'Select all on this page' }));
    fireEvent.click(screen.getByTestId('script-bulk-action-bulkDelete'));
    const question = await screen.findByTestId('script-bulk-delete-dialog');
    expect(question).toHaveTextContent('Delete “Disk cleanup”?');
    expect(question).not.toHaveTextContent('Log rotation');
  });

  it('a built-in script cannot be ticked by the system either', async () => {
    session('system');
    const tick = (await draw(ALL, [own, builtIn])).getByTestId('script-table-select-s2');
    expect(tick).toHaveAccessibleDescription('System scripts are read-only');
  });

  it.each([
    ['an organization admin, a script of the organization', 'organization', { ...provider, orgId: 'o1' }, {}],
    ['a partner admin, a script of all organizations', 'partner', provider, { canManagePartnerWide: true }],
    ['the system, a built-in script', 'system', builtIn, {}],
  ] as const)('%s: everything as before', async (_who, scope, script, user) => {
    session(scope);
    expect(inMenu(await draw(ALL, [own, script], user), 's2')).toEqual(['edit', 'duplicate', 'delete']);
  });

  it('while the session is not read yet, a script of all organizations offers no change', async () => {
    expect(inMenu(await draw(ALL, [own, provider]), 's2')).toEqual(['duplicate']);
  });
});
