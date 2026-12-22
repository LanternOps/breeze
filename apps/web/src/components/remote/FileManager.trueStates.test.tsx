import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FileManager from './FileManager';

const mockFetchWithAuth = vi.fn();
const mockShowToast = vi.fn();

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => mockFetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/components/shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/shared/Toast')>()),
  showToast: (...args: unknown[]) => mockShowToast(...args),
}));

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const file = (path: string, name = path.split(/[\\/]/).pop()!) => ({ name, path, type: 'file', size: 1 });

/** Listings answer with `listing`; a copy, move or delete with `action`. */
function open(path: string, listing: Record<string, unknown>, action?: () => Response) {
  mockFetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return action!();
    if (url.includes('/files/drives')) return answer({ data: [] });
    if (url.includes('/files/trash')) return answer(listing);
    return answer(listing);
  });
  render(<FileManager deviceId="device-1" deviceHostname="host-1" initialPath={path} osType={path.startsWith('/') ? 'linux' : 'windows'} />);
}

const posted = () => {
  const call = mockFetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST')!;
  return { url: String(call[0]), body: JSON.parse(String((call[1] as RequestInit).body)) };
};
const pick = async (name: string) => fireEvent.click(await screen.findByText(name));
const run = async (action: 'Copy to' | 'Move to') => {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(action, 'i') }));
  fireEvent.click(await screen.findByRole('button', { name: /select folder/i }));
};
const errorToasts = () => mockShowToast.mock.calls.map(([toast]) => toast).filter((toast) => toast.type === 'error');

beforeEach(() => {
  mockFetchWithAuth.mockReset();
  mockShowToast.mockReset();
});

describe('FileManager copy and move', () => {
  it.each([
    ['Copy to', 'copy', 'C:\\My Files\\year end.xlsx', 'C:\\My Files', 'C:\\My Files\\year end.xlsx'],
    ['Move to', 'move', 'C:\\report.txt', 'C:\\', 'C:\\report.txt'],
    ['Copy to', 'copy', '/srv/report.txt', '/srv', '/srv/report.txt'],
  ] as const)('%s: sends %s of %s with a path the device can use', async (label, verb, source, folder, destination) => {
    open(folder, { path: folder, data: [file(source)] }, () => answer({ results: [{ sourcePath: source, status: 'success' }] }));
    await pick(source.split(/[\\/]/).pop()!);
    await run(label);
    await waitFor(() => expect(posted().url).toContain(`/files/${verb}`));
    expect(posted().body).toEqual({ items: [{ sourcePath: source, destPath: destination }] });
    expect(errorToasts()).toEqual([]);
  });
});

describe('FileManager says when an action failed', () => {
  const listing = { path: '/srv', data: [file('/srv/a.txt'), file('/srv/b.txt')] };

  it.each([['Copy to', 'copied'], ['Move to', 'moved']] as const)('%s: a refused item is named, with the reason of the device', async (label, word) => {
    open('/srv', listing, () => answer({ results: [
      { sourcePath: '/srv/a.txt', status: 'failure', error: 'permission denied' },
    ] }));
    await pick('a.txt');
    await run(label);
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(new RegExp(`1 of 1 .*${word}`));
    expect(errorToasts()[0].detail).toBe('a.txt: permission denied');
    // The reason of every item stays to be read after the toast is gone.
    expect(screen.getByText('a.txt: permission denied')).toBeInTheDocument();
  });

  it('delete: says how many of them failed', async () => {
    open('/srv', listing, () => answer({ results: [
      { path: '/srv/a.txt', status: 'success' },
      { path: '/srv/b.txt', status: 'failure', error: 'in use' },
    ] }));
    await pick('a.txt');
    fireEvent.click(screen.getByText('b.txt'), { ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Move To Trash' }));
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(/1 of 2 .*deleted/);
    expect(errorToasts()[0].detail).toBe('b.txt: in use');
  });

  it('does not call an unconfirmed item failed', async () => {
    open('/srv', listing, () => answer({ results: [
      { sourcePath: '/srv/a.txt', status: 'failure', unverified: true, error: 'timed out' },
    ] }));
    await pick('a.txt');
    await run('Copy to');
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));
    expect(mockShowToast.mock.calls[0]![0].message).toMatch(/did not confirm 1 of 1/);
  });

  it('no answer in time is unconfirmed, not failed, and the folder is read again', async () => {
    open('/srv', listing, () => { throw new DOMException('Request timed out after 30s', 'TimeoutError'); });
    await pick('a.txt');
    await run('Move to');
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(/did not confirm 1 of 1/);
    const listings = () => mockFetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => /\/files\?/.test(url)).length;
    await waitFor(() => expect(listings()).toBeGreaterThanOrEqual(2));
    // Nothing stays picked: the same click must not run the action twice.
    expect(screen.queryByRole('button', { name: /move to/i })).toBeNull();
  });

  it('a request that failed as a whole says why', async () => {
    open('/srv', listing, () => answer({ error: 'The agent refused.', code: 'AGENT_EXECUTION_FAILED' }, 500));
    await pick('a.txt');
    await run('Move to');
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toBe('The agent refused.');
  });
});

describe('FileManager says when a list was cut', () => {
  it('in a folder', async () => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')], truncated: true });
    await screen.findByText('a.txt');
    expect(screen.getByTestId('folder-truncated')).toHaveTextContent('1');
  });

  it('and says nothing when it was not', async () => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')] });
    await screen.findByText('a.txt');
    expect(screen.queryByTestId('folder-truncated')).toBeNull();
  });

  it('in the folder picker', async () => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')], truncated: true });
    await pick('a.txt');
    fireEvent.click(screen.getByRole('button', { name: /copy to/i }));
    expect(await within(await screen.findByRole('dialog')).findByTestId('folder-picker-truncated')).toBeInTheDocument();
  });

  it('in the trash, where nothing readable is not the same as empty', async () => {
    open('/srv', { data: [], truncated: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Trash' }));
    expect(await screen.findByTestId('trash-truncated')).toBeInTheDocument();
    expect(screen.queryByText('Empty')).toBeNull();
  });
});
