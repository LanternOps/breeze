import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FileManager from './FileManager';

const mockFetchWithAuth = vi.fn();
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => mockFetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));

const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const file = (path: string) => ({ name: path.split('/').pop()!, path, type: 'file', size: 1 });
const folder = (path: string) => ({ ...file(path), type: 'directory' });

const FOLDERS: Record<string, unknown[]> = {
  '/A': [file('/A/a1.txt'), file('/A/a2.txt'), folder('/A/B')],
  '/A/B': [file('/A/B/b1.txt'), file('/A/B/b2.txt'), file('/A/B/b3.txt'), folder('/A/B/Target')],
  '/A/B/Target': [],
};
const ALL_NAMES = ['a1.txt', 'a2.txt', 'b1.txt', 'b2.txt', 'b3.txt', 'b4.txt'];

/** Folders whose listing waits until it is let go. */
let held: Record<string, Promise<void>> = {};
let listings: typeof FOLDERS;

beforeEach(() => {
  held = {};
  listings = { ...FOLDERS };
  mockFetchWithAuth.mockReset();
  mockFetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { items?: unknown[]; paths?: unknown[] };
      return answer({ results: (body.items ?? body.paths ?? []).map(() => ({ status: 'success' })) });
    }
    const parsed = new URL(url, 'http://x');
    if (!parsed.pathname.endsWith('/files')) return answer({ data: [] });
    const path = parsed.searchParams.get('path')!;
    await held[path];
    return answer({ data: listings[path] ?? [], path });
  });
});

const openA = async () => {
  render(<FileManager deviceId="device-1" deviceHostname="host-1" initialPath="/A" osType="linux" />);
  await screen.findByText('a1.txt');
};
const openB = async () => {
  fireEvent.click(screen.getByText('B'));
  await screen.findByText('b1.txt');
};
const selectAll = () => screen.queryByRole('checkbox', { name: 'Select all' });
const posts = () => mockFetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
const namesIn = (dialog: HTMLElement) => ALL_NAMES.filter((name) => within(dialog).queryByText(name));

type Action = 'Delete' | 'Copy to' | 'Move to';
const ACTIONS: Action[] = ['Delete', 'Copy to', 'Move to'];

const openDialog = async (action: Action) => {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${action}`, 'i') }));
  return screen.findByRole('dialog');
};

/** Confirms the open dialog; answers the names that were sent. */
const confirm = async (action: Action) => {
  const dialog = screen.getByRole('dialog');
  if (action === 'Delete') {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move To Trash' }));
  } else {
    fireEvent.click(await within(dialog).findByText('Target'));
    await within(dialog).findByText('No Subdirectories');
    fireEvent.click(within(dialog).getByRole('button', { name: /select folder/i }));
  }
  await waitFor(() => expect(posts()).toHaveLength(1));
  const body = JSON.parse(String((posts()[0]![1] as RequestInit).body)) as { paths?: string[]; items?: { sourcePath: string }[] };
  const paths = body.paths ?? body.items!.map((item) => item.sourcePath);
  expect(paths.every((path) => path.startsWith('/A/B/')), paths.join()).toBe(true);
  return paths.map((path) => path.split('/').pop());
};

describe.each(ACTIONS)('%s sends what its dialog names', (action) => {
  it('after a Shift-click first and a Ctrl-click then in a folder opened from another', async () => {
    await openA();
    await openB();
    fireEvent.click(screen.getByText('b1.txt'), { shiftKey: true });
    fireEvent.click(screen.getByText('b2.txt'), { ctrlKey: true });
    expect(screen.getByText('2 selected')).toBeInTheDocument();
    expect(namesIn(await openDialog(action))).toEqual(['b1.txt', 'b2.txt']);
    expect(await confirm(action)).toEqual(['b1.txt', 'b2.txt']);
  });

  it('after a click on the header checkbox while the folder loads', async () => {
    await openA();
    const arrives = Promise.withResolvers<void>();
    held['/A/B'] = arrives.promise;
    fireEvent.click(screen.getByText('B'));
    const box = selectAll();
    if (box) fireEvent.click(box);
    expect(screen.queryByText(/ selected$/)).toBeNull();
    arrives.resolve();
    await screen.findByText('b1.txt');
    expect(screen.queryByText(/ selected$/)).toBeNull();
    expect(selectAll()).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByText('b3.txt'), { ctrlKey: true });
    expect(namesIn(await openDialog(action))).toEqual(['b3.txt']);
    expect(await confirm(action)).toEqual(['b3.txt']);
  });

  it('when the list is read again behind the open dialog', async () => {
    await openA();
    await openB();
    fireEvent.click(screen.getByText('b2.txt'));
    fireEvent.click(screen.getByText('b1.txt'), { ctrlKey: true });
    const dialog = await openDialog(action);
    // The device has another list by now: one of the files is gone, one is new.
    listings['/A/B'] = [file('/A/B/b2.txt'), file('/A/B/b4.txt'), folder('/A/B/Target')];
    fireEvent.click(screen.getByTitle('Refresh'));
    await screen.findByText('b4.txt');
    expect(namesIn(dialog)).toEqual(['b1.txt', 'b2.txt']);
    // In the order in which they were shown, not the order of the clicks.
    expect(await confirm(action)).toEqual(['b1.txt', 'b2.txt']);
  });
});

describe('FileManager selection', () => {
  const selected = () => ALL_NAMES.filter((name) => screen.queryByText(name)?.closest('tr')?.className.includes('bg-primary/10'));

  it('a Shift-click without an earlier click in this folder takes only that item', async () => {
    await openA();
    fireEvent.click(screen.getByText('a2.txt'));
    await openB();
    fireEvent.click(screen.getByText('b3.txt'), { shiftKey: true });
    expect(selected()).toEqual(['b3.txt']);
  });

  it('a Shift-click takes the range from the item clicked before', async () => {
    await openA();
    await openB();
    fireEvent.click(screen.getByText('b3.txt'));
    fireEvent.click(screen.getByText('b1.txt'), { shiftKey: true });
    expect(selected()).toEqual(['b1.txt', 'b2.txt', 'b3.txt']);
    // From the same item again, not from the end of the last range.
    fireEvent.click(screen.getByText('b2.txt'), { shiftKey: true });
    expect(selected()).toEqual(['b2.txt', 'b3.txt']);
  });

  it('a Shift-click follows the order that is shown', async () => {
    await openA();
    await openB();
    fireEvent.click(screen.getByRole('columnheader', { name: /^Name/ }));
    fireEvent.click(screen.getByText('b3.txt'));
    fireEvent.click(screen.getByText('b2.txt'), { shiftKey: true });
    expect(selected()).toEqual(['b2.txt', 'b3.txt']);
  });

  it('the header checkbox takes all that is shown, and lets it go again', async () => {
    await openA();
    fireEvent.click(selectAll()!);
    expect(screen.getByText('3 selected')).toBeInTheDocument();
    fireEvent.click(selectAll()!);
    expect(screen.queryByText(/ selected$/)).toBeNull();
  });

  it('downloads the selected files of the open folder only', async () => {
    await openA();
    await openB();
    fireEvent.click(screen.getByText('b1.txt'), { shiftKey: true });
    fireEvent.click(screen.getByText('b2.txt'), { ctrlKey: true });
    const toolbar = screen.getByText('2 selected').parentElement!;
    await act(async () => { fireEvent.click(within(toolbar).getAllByRole('button', { name: 'Download' })[0]!); });
    const asked = mockFetchWithAuth.mock.calls.map(([url]) => new URL(String(url), 'http://x'))
      .filter((url) => url.pathname.endsWith('/files/download')).map((url) => url.searchParams.get('path'));
    expect(asked).toEqual(['/A/B/b1.txt', '/A/B/b2.txt']);
  });

  it('closes the context menu of an item when another folder is asked for', async () => {
    await openA();
    fireEvent.contextMenu(screen.getByText('a1.txt'));
    const menu = () => screen.queryAllByRole('button', { name: /^Copy to/i }).length;
    expect(menu()).toBe(1);
    fireEvent.change(screen.getByLabelText('Folder path'), { target: { value: '/A/B' } });
    fireEvent.submit(screen.getByLabelText('Folder path').closest('form')!);
    expect(menu()).toBe(0);
    await screen.findByText('b1.txt');
  });
});

describe('the boxes that select files', () => {
  const box = (name: string) => screen.getByRole('checkbox', { name: `Select ${name}` });
  const gets = () => mockFetchWithAuth.mock.calls.filter(([url]) => String(url).includes('download'));

  it('are checkboxes with a name and a state, for the keyboard too', async () => {
    await openA();
    expect(selectAll()).toHaveAttribute('aria-checked', 'false');
    const user = userEvent.setup();
    box('a1.txt').focus();
    await user.keyboard(' ');
    expect(box('a1.txt')).toHaveAttribute('aria-checked', 'true');
    expect(selectAll()).toHaveAttribute('aria-checked', 'mixed');
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(box('a1.txt')).toHaveAttribute('aria-checked', 'false');
    selectAll()!.focus();
    await user.keyboard(' ');
    expect(selectAll()).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('3 selected')).toBeInTheDocument();
  });

  it('select a folder without opening it', async () => {
    await openA();
    const user = userEvent.setup();
    box('B').focus();
    await user.keyboard('{Enter}');
    expect(box('B')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('a1.txt')).toBeInTheDocument();
  });

  it('two quick clicks on a box do not download the file', async () => {
    await openA();
    await userEvent.dblClick(box('a1.txt'));
    expect(box('a1.txt')).toHaveAttribute('aria-checked', 'false');
    expect(gets()).toHaveLength(0);
  });

  it('two quick clicks on Download do not start a third download through the row', async () => {
    await openA();
    await userEvent.dblClick(within(screen.getByText('a1.txt').closest('tr')!).getByTitle('Download'));
    expect(gets()).toHaveLength(2);
  });
});
