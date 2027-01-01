import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import ScriptCategoryTree from './ScriptCategoryTree';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
let finishPut: (() => void) | null = null;

const dialog = (name: string) => screen.queryByRole('dialog', { name });
const nameField = () => screen.getByRole('textbox') as HTMLInputElement;
const type = (value: string) => fireEvent.change(nameField(), { target: { value } });
const escape = () => fireEvent.keyDown(nameField(), { key: 'Escape' });
const question = () => screen.queryByTestId('settings-discard-dialog');
const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [url, JSON.parse(String(init?.body)) as unknown]);

function openMenu(item: string) {
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Backup' }).parentElement!);
  const button = screen.getByRole('button', { name: item });
  button.focus();
  fireEvent.click(button);
}

beforeEach(async () => {
  finishPut = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url, init) => {
    if (init?.method === 'PUT') {
      if (finishPut) await new Promise<void>((done) => { finishPut = done; });
      return new Response('{}', { status: 200 });
    }
    return new Response(JSON.stringify({
      data: [{ id: 's1', name: 'Copy files', category: 'Backup' }, { id: 's2', name: 'Patch', category: 'Updates' }],
      pagination: { total: 2, page: 1, limit: 100 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  render(<ScriptCategoryTree />);
  await screen.findByRole('button', { name: 'Backup' });
});

describe('renaming a category', () => {
  it('sends the new name for the scripts of that category', async () => {
    openMenu('Rename');
    type('Copies');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts()).toEqual([['/scripts/s1', { category: 'Copies' }]]));
    expect(await screen.findByRole('button', { name: 'Copies' })).toBeInTheDocument();
  });

  it('opens with the name, and closes with Escape while it is unchanged', async () => {
    openMenu('Rename');
    expect(dialog('Rename Category')).toBeInTheDocument();
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(nameField()).toHaveValue('Backup');
    escape();
    expect(dialog('Rename Category')).toBeNull();
    expect(screen.getByRole('button', { name: 'Backup' })).toHaveFocus();
  });

  it('asks before Escape loses a new name', () => {
    openMenu('Rename');
    type('Copies');
    escape();
    expect(question()).toBeInTheDocument();
    expect(nameField()).toHaveValue('Copies');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(dialog('Rename Category')).toBeNull();
    expect(screen.getByRole('button', { name: 'Backup' })).toBeInTheDocument();
    expect(puts()).toEqual([]);
  });

  it('stays open while the name is saved', async () => {
    finishPut = () => {};
    openMenu('Rename');
    type('Copies');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts()).toHaveLength(1));
    escape();
    expect(dialog('Rename Category')).toBeInTheDocument();
    expect(question()).toBeNull();
    await act(async () => finishPut!());
    await waitFor(() => expect(dialog('Rename Category')).toBeNull());
  });
});

describe('a new category', () => {
  it('asks before Escape loses its name, and starts empty the next time', () => {
    fireEvent.click(screen.getByRole('button', { name: 'New Category' }));
    type('Audit');
    escape();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(dialog('New Category')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New Category' }));
    expect(nameField()).toHaveValue('');
  });

  it('is added under the category it was opened for', () => {
    openMenu('Add Subcategory');
    expect(dialog('Add Subcategory')).toBeInTheDocument();
    type('Nightly');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Nightly' })).toBeInTheDocument();
  });
});

describe('the question before a category is deleted', () => {
  it('names the category; Escape deletes nothing', () => {
    openMenu('Delete');
    expect(dialog('Delete Category')).toHaveTextContent('Backup');
    fireEvent.keyDown(screen.getByTestId('script-category-delete-confirm'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Backup' })).toBeInTheDocument();
  });

  it('removes that category only', () => {
    openMenu('Delete');
    fireEvent.click(screen.getByTestId('script-category-delete-confirm'));
    expect(screen.queryByRole('button', { name: 'Backup' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Updates' })).toBeInTheDocument();
  });
});
