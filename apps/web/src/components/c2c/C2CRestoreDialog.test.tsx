import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import C2CRestoreDialog from './C2CRestoreDialog';
import { answer, CONNECTION, item, itemParams } from './c2cTestApi';

const fetchMock = vi.mocked(fetchWithAuth);
let connections: () => Response;
let items: (url: string) => Response;

const draw = () => render(<C2CRestoreDialog orgId="org-1" onClose={vi.fn()} />);
const itemCalls = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/c2c/items'));

describe('C2CRestoreDialog (Cloud Backup, a hidden feature)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    connections = () => answer({ data: [CONNECTION] });
    items = () => answer({ data: [item('a'), item('b')], total: 120 });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      return url.startsWith('/c2c/items') ? items(url) : connections();
    });
  });

  it('not previewed: renders nothing and never requests the c2c API', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const { baseElement } = draw();

    expect(baseElement.querySelector('[role="dialog"]')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('previewed: reads connections and items of its organization', async () => {
    draw();
    await screen.findByText('Item a');
    expect(fetchMock.mock.calls.map(([url]) => String(url).split('?')[0]).sort()).toEqual(['/c2c/connections', '/c2c/items']);
    for (const [, options] of fetchMock.mock.calls) expect(options).toMatchObject({ orgIdOverride: 'org-1' });
  });

  it('counts the shown rows against all of them, and pages', async () => {
    items = (url) => {
      const offset = Number(itemParams(url).get('offset') ?? 0);
      return answer({ data: [item(`at-${offset}`)], total: 120 });
    };
    draw();
    await screen.findByText('Item at-0');
    expect(screen.getByTestId('c2c-restore-count').textContent).toBe('1 of 120 items shown, 0 selected');

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('c2c-restore-items-pager-next'));
    await screen.findByText('Item at-50');
    expect(screen.getByTestId('c2c-restore-count').textContent).toBe('1 of 120 items shown, 1 selected');
    // A selected item of another page is still named.
    expect(screen.getByTestId('c2c-restore-selection').textContent).toContain('Item at-0');
  });

  it('waits for a pause in typing, keeps the rows, and says that the user filter needs the whole address', async () => {
    draw();
    await screen.findByText('Item a');
    const box = screen.getByPlaceholderText('Whole email address of the user');
    expect(document.getElementById(box.getAttribute('aria-describedby')!)?.textContent).toContain('only the whole address');
    for (const value of ['a', 'an', 'ann@example.com']) fireEvent.change(box, { target: { value } });
    expect(itemCalls()).toHaveLength(1);
    expect(screen.getByText('Item a')).toBeTruthy();
    await waitFor(() => expect(itemCalls()).toHaveLength(2));
    expect(itemParams(itemCalls()[1]!).get('userEmail')).toBe('ann@example.com');
  });

  it('shows a failed read as an error with Retry and no empty text', async () => {
    items = () => answer({ error: 'The database is away' }, 500);
    draw();
    expect((await screen.findByTestId('c2c-restore-items-error')).textContent).toContain('The database is away');
    expect(screen.queryByText(/No backup items matched/)).toBeNull();
    items = () => answer({ data: [item('a')], total: 1 });
    fireEvent.click(screen.getByTestId('c2c-restore-items-error-retry'));
    await screen.findByText('Item a');
    expect(screen.queryByTestId('c2c-restore-items-error')).toBeNull();
  });

  it('says first that restore is not available, and offers nothing that looks like one', async () => {
    draw();
    await screen.findByText('Item a');
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('p')?.textContent).toBe('Restore is not available yet. You can search and look at the backed-up items.');
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    expect(screen.getByTestId('c2c-restore-count').textContent).toContain('1 selected');
    expect(dialog.textContent).not.toMatch(/ready/i);
    const names = screen.getAllByRole('button').map((button) => button.textContent ?? '');
    // The two choices of a target are not a way to start one.
    expect(names.filter((name) => /restore/i.test(name) && !/^Restore to /.test(name))).toEqual([]);
    expect(screen.getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0);
  });

  it('Reset clears the filters and the selection, reads again, and shows a failure', async () => {
    draw();
    await screen.findByText('Item a');
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.change(screen.getByPlaceholderText('Search subject or file name'), { target: { value: 'inv' } });
    await waitFor(() => expect(itemParams(itemCalls().at(-1)!).get('search')).toBe('inv'));

    items = () => answer({ error: 'The database is away' }, 500);
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect((await screen.findByTestId('c2c-restore-items-error')).textContent).toContain('The database is away');
    expect(itemParams(itemCalls().at(-1)!).get('search')).toBeNull();
    expect((screen.getByPlaceholderText('Search subject or file name') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('c2c-restore-count').textContent).toContain('0 selected');
  });
});
