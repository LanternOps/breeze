import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';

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
const onEdit = vi.fn();

const draw = async (permissions: readonly object[] | undefined) => {
  useAuthStore.setState({ user: { permissions } as never });
  render(<ScriptList scripts={ROWS} onEdit={onEdit} onDuplicate={vi.fn()} onDelete={vi.fn()} />);
  const table = within(await screen.findByTestId('script-table'));
  expect(table.getByText('Disk cleanup')).toBeInTheDocument();
  expect(table.getByText('Log rotation')).toBeInTheDocument();
  return table;
};

beforeEach(() => {
  onEdit.mockReset();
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
