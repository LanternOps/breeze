import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

const under = (path: string, name: string) => `${path.replace(/[\\/]$/, '')}${path.startsWith('/') ? '/' : '\\'}${name}`;
/** What the folder "Target" below the opened one answers. */
let target: () => Response = () => answer({ data: [] });

/**
 * The opened folder answers with `listing` and has a subfolder "Target"; a copy,
 * move or delete answers with `action`.
 */
function open(path: string, listing: Record<string, unknown>, action?: () => Response, osType = path.startsWith('/') ? 'linux' : 'windows') {
  const targetPath = under(path, 'Target');
  const data = listing.data as unknown[];
  const opened = { ...listing, data: listing.truncated ? data : [...data, { name: 'Target', path: targetPath, type: 'directory' }] };
  mockFetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return action!();
    if (url.includes('/files/drives')) return answer({ data: [] });
    if (url.includes('/files/trash')) return answer(listing);
    return new URL(url, 'http://x').searchParams.get('path') === targetPath ? target() : answer(opened);
  });
  render(<FileManager deviceId="device-1" deviceHostname="host-1" initialPath={path} osType={osType} />);
}

const posted = () => {
  const call = mockFetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST')!;
  return { url: String(call[0]), body: JSON.parse(String((call[1] as RequestInit).body)) };
};
const pick = async (name: string) => fireEvent.click(await screen.findByText(name));
const posts = () => mockFetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
const openPicker = async (action: 'Copy to' | 'Move to') => {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(action, 'i') }));
  return within(await screen.findByRole('dialog'));
};
const selectFolder = () => screen.getByRole('button', { name: /select folder/i });
const run = async (action: 'Copy to' | 'Move to') => {
  const picker = await openPicker(action);
  fireEvent.click(await picker.findByText('Target'));
  await picker.findByText('No Subdirectories');
  fireEvent.click(selectFolder());
};
const errorToasts = () => mockShowToast.mock.calls.map(([toast]) => toast).filter((toast) => toast.type === 'error');

beforeEach(() => {
  mockFetchWithAuth.mockReset();
  mockShowToast.mockReset();
  target = () => answer({ data: [] });
});

describe('FileManager copy and move', () => {
  it.each([
    ['Copy to', 'copy', 'C:\\My Files\\year end.xlsx', 'C:\\My Files', 'C:\\My Files\\Target\\year end.xlsx'],
    ['Move to', 'move', 'C:\\report.txt', 'C:\\', 'C:\\Target\\report.txt'],
    ['Copy to', 'copy', '/srv/report.txt', '/srv', '/srv/Target/report.txt'],
  ] as const)('%s: sends %s of %s with a path the device can use', async (label, verb, source, folder, destination) => {
    open(folder, { path: folder, data: [file(source)] }, () => answer({ results: [{ sourcePath: source, status: 'success' }] }));
    await pick(source.split(/[\\/]/).pop()!);
    await run(label);
    await waitFor(() => expect(posted().url).toContain(`/files/${verb}`));
    expect(posted().body).toEqual({ items: [{ sourcePath: source, destPath: destination }] });
    expect(errorToasts()).toEqual([]);
  });
});

describe('FileManager checks the target folder first', () => {
  const opened = (path: string, names: string[]) => ({ path, data: names.map((name) => file(under(path, name), name)) });
  const done = () => answer({ results: [{ status: 'success' }] });

  it.each(['Copy to', 'Move to'] as const)('%s: the folder the items are in cannot be chosen, and nothing is sent', async (label) => {
    open('/srv', opened('/srv', ['a.txt']), done);
    await pick('a.txt');
    const picker = await openPicker(label);
    await picker.findByText('Target');
    expect(selectFolder()).toBeDisabled();
    expect(screen.getByTestId('folder-picker-refusal')).toHaveTextContent('already in this folder');
    fireEvent.click(selectFolder());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(0);
    // Another folder can be chosen.
    fireEvent.click(picker.getByText('Target'));
    await waitFor(() => expect(selectFolder()).toBeEnabled());
    expect(screen.queryByTestId('folder-picker-refusal')).toBeNull();
  });

  it.each(['Copy to', 'Move to'] as const)('%s: sends nothing when the target has become the folder of the items since it was chosen', async (label) => {
    // The picker reads "Target"; when it is read again before the write, the
    // device follows an alias back to the opened folder.
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')] }, () => answer({ results: [{ status: 'success' }] }));
    const read = mockFetchWithAuth.getMockImplementation()!;
    mockFetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      const query = new URL(url, 'http://x').searchParams;
      return query.get('path') === '/srv/Target' && query.has('limit') ? answer({ path: '/srv', data: [] }) : read(url, init);
    });
    await pick('a.txt');
    await run(label);
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(/already in this folder/);
    expect(posts()).toHaveLength(0);
  });

  it('sends nothing when the device says the target is the folder of the items', async () => {
    target = () => answer({ path: '/srv/', data: [] });
    open('/srv', opened('/srv', ['a.txt']), done);
    await pick('a.txt');
    const picker = await openPicker('Copy to');
    fireEvent.click(await picker.findByText('Target'));
    await waitFor(() => expect(screen.getByTestId('folder-picker-refusal')).toBeInTheDocument());
    expect(selectFolder()).toBeDisabled();
    expect(posts()).toHaveLength(0);
  });

  it.each([
    ['Copy to', '/srv', 'linux', '/srv/Target'],
    ['Move to', '/Users/ann', 'macos', '/users/ANN/target/inner'],
    ['Copy to', 'C:\\Work', 'windows', 'c:/work/TARGET'],
  ] as const)('%s: a folder in %s on %s cannot go into itself, and nothing is sent', async (label, folder, osType, listed) => {
    target = () => answer({ path: listed, data: [] });
    open(folder, opened(folder, ['a.txt']), done, osType);
    fireEvent.contextMenu(await screen.findByText('Target'));
    const picker = await openPicker(label);
    fireEvent.click(await picker.findByRole('button', { name: 'Target' }));
    await picker.findByText('No Subdirectories');
    expect(screen.getByTestId('folder-picker-refusal')).toHaveTextContent('into itself');
    fireEvent.click(selectFolder());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(0);
  });

  it.each(['Copy to', 'Move to'] as const)('%s: an item cannot replace the folder it lies in, and nothing is sent', async (label) => {
    target = () => answer({ path: '/x', data: [] });
    open('/x/Target/deep', opened('/x/Target/deep', ['a.txt']), done);
    await screen.findByText('a.txt');
    fireEvent.contextMenu(screen.getAllByText('Target').at(-1)!); // The first one is in the path above the list.
    const picker = await openPicker(label);
    await waitFor(() => expect(picker.getAllByRole('button', { name: 'Target' })).toHaveLength(2));
    fireEvent.click(picker.getAllByRole('button', { name: 'Target' }).at(-1)!);
    await picker.findByText('No Subdirectories');
    expect(screen.getByTestId('folder-picker-refusal')).toHaveTextContent('would replace the folder');
    fireEvent.click(selectFolder());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(0);
  });

  // A question too many does no harm; a file replaced without one does.
  it.each([
    ['Straße.txt', 'strasse.txt'],
    ['ΟΔΟΣ.txt', 'οδος.txt'],
    ['caf\u00e9.txt', 'cafe\u0301.txt'],
  ])('on macOS asks before %s is replaced by %s', async (present, chosen) => {
    target = () => answer(opened('/Users/ann/Target', [present]));
    open('/Users/ann', opened('/Users/ann', [chosen]), done, 'macos');
    await pick(chosen);
    await run('Copy to');
    expect(await screen.findByTestId('replace-names-list')).toHaveTextContent(chosen);
    expect(posts()).toHaveLength(0);
  });

  const pickBoth = async () => {
    await pick('a.txt');
    fireEvent.click(screen.getByText('b.txt'), { ctrlKey: true });
  };

  it.each([
    ['Copy to', 'replace', ['a.txt', 'b.txt']],
    ['Move to', 'skip', ['b.txt']],
  ] as const)('%s: names what exists there and asks; "%s" sends %j', async (label, choice, sent) => {
    target = () => answer({ data: [file('/srv/Target/a.txt')] });
    open('/srv', opened('/srv', ['a.txt', 'b.txt']), done);
    await pickBoth();
    await run(label);
    const names = await screen.findByTestId('replace-names-list');
    expect(names).toHaveTextContent(/^a\.txt$/);
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId(`replace-names-${choice}`));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posted().body.items.map((item: { destPath: string }) => item.destPath)).toEqual(sent.map((name) => `/srv/Target/${name}`));
    expect(screen.queryByTestId('replace-names-list')).toBeNull();
  });

  it.each(['cancel', 'skip'])('sends nothing on "%s" when every name exists', async (choice) => {
    target = () => answer({ data: [file('/srv/Target/a.txt')] });
    open('/srv', opened('/srv', ['a.txt']), done);
    await pick('a.txt');
    await run('Copy to');
    await screen.findByTestId('replace-names-list');
    fireEvent.click(choice === 'skip' ? screen.getByTestId('replace-names-skip') : screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('replace-names-list')).toBeNull());
    expect(posts()).toHaveLength(0);
  });

  it('takes names as the device does: another case is the same name on Windows, not on Linux', async () => {
    target = () => answer({ data: [{ name: 'A.TXT', path: 'x', type: 'file' }] });
    open('C:\\Data', opened('C:\\Data', ['a.txt']), done);
    await pick('a.txt');
    await run('Copy to');
    expect(await screen.findByTestId('replace-names-list')).toHaveTextContent('a.txt');
  });

  it('sends a name that only differs in case on Linux', async () => {
    target = () => answer({ data: [{ name: 'A.TXT', path: 'x', type: 'file' }] });
    open('/srv', opened('/srv', ['a.txt']), done);
    await pick('a.txt');
    await run('Copy to');
    await waitFor(() => expect(posts()).toHaveLength(1));
  });

  it.each([
    ['cannot be read', () => answer({ error: 'permission denied', code: 'AGENT_EXECUTION_FAILED' }, 500), /could not be read/],
    ['does not answer', () => { throw new TypeError('network down'); }, /could not be read/],
    ['is larger than the device lists', () => answer({ data: [], truncated: true }), /more items than the device can list/],
  ])('says so and sends nothing when the target %s', async (_label, reply, message) => {
    open('/srv', opened('/srv', ['a.txt']), done);
    await pick('a.txt');
    const picker = await openPicker('Copy to');
    fireEvent.click(await picker.findByText('Target'));
    await picker.findByText('No Subdirectories');
    target = reply;
    fireEvent.click(selectFolder());
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(message);
    expect(posts()).toHaveLength(0);
  });

  it('asks the device for all the names it can list', async () => {
    open('/srv', opened('/srv', ['a.txt']), done);
    await pick('a.txt');
    await run('Copy to');
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(mockFetchWithAuth.mock.calls.some(([url]) => String(url).includes('limit=5000'))).toBe(true);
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
    expect(mockShowToast.mock.calls[0]![0].message).toMatch(/not known whether 1 of 1/);
  });

  it('no answer in time is unconfirmed, not failed, and the folder is read again', async () => {
    open('/srv', listing, () => { throw new DOMException('Request timed out after 30s', 'TimeoutError'); });
    await pick('a.txt');
    await run('Move to');
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(/not known whether 1 of 1/);
    const listings = () => mockFetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => /\/files\?/.test(url)).length;
    await waitFor(() => expect(listings()).toBeGreaterThanOrEqual(2));
    // Nothing stays picked: the same click must not run the action twice.
    expect(screen.queryByRole('button', { name: /move to/i })).toBeNull();
  });

  it.each([
    ['an answer without a code of ours', () => answer({ error: 'Internal Server Error' }, 500)],
    ['a page from something in between', () => new Response('<html>Bad gateway</html>', { status: 502 })],
  ])('%s is unconfirmed, not failed', async (_label, reply) => {
    open('/srv', listing, reply);
    await pick('a.txt');
    await run('Copy to');
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(/not known whether 1 of 1/);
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

describe('FileManager checks the open folder before an upload', () => {
  /** The folder as it is on the device when it is read for the upload; the page still shows `shown`. */
  const upload = async (path: string, osType: string, shown: string[], names: string[], now?: () => Response) => {
    const listing = (present: string[]) => ({ path, data: present.map((name) => file(under(path, name), name)) });
    const reads: string[] = [];
    mockFetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return answer({ success: true, data: { path: 'x' } });
      if (url.includes('/files/drives')) return answer({ data: [] });
      reads.push(new URL(url, 'http://x').searchParams.get('limit') ?? 'shown');
      return reads.at(-1) === 'shown' || !now ? answer(listing(shown)) : now();
    });
    const { container } = render(<FileManager deviceId="device-1" deviceHostname="host-1" initialPath={path} osType={osType} />);
    await screen.findByText(shown[0]!);
    const input = container.querySelector('input[type="file"]')!;
    fireEvent.change(input, { target: { files: names.map((name) => new File(['x'], name)) } });
    await waitFor(() => expect(reads).toContain('5000'));
  };
  const written = () => posts().map(([, init]) => JSON.parse(String((init as RequestInit).body)).path);

  it('writes a file with a new name without a question', async () => {
    await upload('/srv', 'linux', ['a.txt'], ['b.txt']);
    await waitFor(() => expect(written()).toEqual(['/srv/b.txt']));
    expect(screen.queryByTestId('replace-names-list')).toBeNull();
  });

  it.each([
    ['replace', ['/srv/a.txt', '/srv/b.txt']],
    ['skip', ['/srv/b.txt']],
  ])('names what exists there and asks; "%s" writes %j', async (choice, paths) => {
    await upload('/srv', 'linux', ['a.txt'], ['a.txt', 'b.txt']);
    const list = await screen.findByTestId('replace-names-list');
    expect(list).toHaveTextContent(/^a\.txt$/);
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId(`replace-names-${choice}`));
    await waitFor(() => expect(written()).toEqual(paths));
  });

  it('writes nothing after Cancel', async () => {
    await upload('/srv', 'linux', ['a.txt'], ['a.txt', 'b.txt']);
    const dialog = within((await screen.findByTestId('replace-names-list')).closest('[role="dialog"]') as HTMLElement);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('replace-names-list')).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it('asks for a file that came to the folder after the page had read it', async () => {
    await upload('C:\\Work', 'windows', ['a.txt'], ['Report.TXT'],
      () => answer({ path: 'C:\\Work', data: [file('C:\\Work\\report.txt', 'report.txt')] }));
    expect(await screen.findByTestId('replace-names-list')).toHaveTextContent('Report.TXT');
    expect(posts()).toHaveLength(0);
  });

  it('asks when two of the files get one name on the device', async () => {
    await upload('C:\\Work', 'windows', ['a.txt'], ['Plan.txt', 'plan.TXT']);
    expect(await screen.findByTestId('replace-names-list')).toHaveTextContent(/^plan\.TXT$/);
    fireEvent.click(screen.getByTestId('replace-names-skip'));
    await waitFor(() => expect(written()).toEqual(['C:\\Work\\Plan.txt']));
  });

  it.each([
    ['cannot be read', () => answer({ error: 'access is denied', code: 'AGENT_EXECUTION_FAILED' }, 500), 'could not be read'],
    ['holds more than can be listed', () => answer({ path: '/srv', data: [], truncated: true }), 'more items than'],
  ])('writes nothing to a folder that %s', async (_case, now, said) => {
    await upload('/srv', 'linux', ['a.txt'], ['b.txt'], now);
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toContain(said);
    expect(posts()).toHaveLength(0);
  });
});

describe('FileManager and an upload that still runs', () => {
  const chosen = (...names: string[]) => fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: names.map((name) => new File(['x'], name)) } });

  it('asks about a name that an earlier upload is still writing', async () => {
    let finish: (response: Response) => void = () => {};
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')] }, () => new Promise<Response>((resolve) => { finish = resolve; }) as unknown as Response);
    await screen.findByText('a.txt');
    chosen('first.bin', 'report.txt');
    await waitFor(() => expect(posts()).toHaveLength(1));
    // `report.txt` waits behind `first.bin`: the device does not list it yet.
    chosen('report.txt');
    expect(await screen.findByTestId('replace-names-list')).toHaveTextContent(/^report\.txt$/);
    expect(posts()).toHaveLength(1);
    fireEvent.click(screen.getByTestId('replace-names-skip'));
    finish(answer({ success: true, data: {} }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    finish(answer({ success: true, data: {} }));
    // Written: from here on only the listing of the device counts.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    chosen('first.bin');
    await waitFor(() => expect(posts()).toHaveLength(3));
  });

  it('asks about a name whose upload ended while the folder was being read', async () => {
    const writes: Array<(response: Response) => void> = [];
    const reads: Array<(response: Response) => void> = [];
    const listing = () => answer({ path: '/srv', data: [file('/srv/a.txt')] });
    mockFetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise<Response>((resolve) => { writes.push(resolve); });
      if (url.includes('/files/drives')) return Promise.resolve(answer({ data: [] }));
      if (url.includes('limit=5000') && writes.length > 0) return new Promise<Response>((resolve) => { reads.push(resolve); });
      return Promise.resolve(listing());
    });
    render(<FileManager deviceId="device-1" deviceHostname="host-1" initialPath="/srv" osType="linux" />);
    await screen.findByText('a.txt');
    chosen('report.txt');
    await waitFor(() => expect(writes).toHaveLength(1));
    chosen('report.txt');
    await waitFor(() => expect(reads).toHaveLength(1));
    // The device listed the folder before the first file was there.
    writes[0]!(answer({ success: true, data: {} }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    reads[0]!(listing());
    expect(await screen.findByTestId('replace-names-list')).toHaveTextContent(/^report\.txt$/);
    expect(writes).toHaveLength(1);
  });

  it('says so when files were chosen while the folder is being read', async () => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')] });
    await screen.findByText('a.txt');
    mockFetchWithAuth.mockImplementation(() => new Promise(() => {}));
    chosen('b.txt');
    chosen('c.txt');
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(/Nothing was uploaded/);
  });
});

describe('FileManager and a device that could not be reached', () => {
  // The command was written: the next heartbeat of the device can still deliver it.
  const waiting = { error: 'The device could not be reached.', code: 'DEVICE_UNREACHABLE', unverified: true };
  const said = /not known.*may still.*Check the folder/;

  it.each(['Copy to', 'Move to', 'Delete'] as const)('%s: says that it is not known and may still happen', async (label) => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')] }, () => answer({ results: [{ sourcePath: '/srv/a.txt', path: '/srv/a.txt', status: 'failure', ...waiting }] }));
    await pick('a.txt');
    if (label === 'Delete') {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Move To Trash' }));
    } else {
      await run(label);
    }
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(said);
    expect(errorToasts()[0].message).not.toMatch(/fail/i);
  });

  it('an upload says so too', async () => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')] }, () => answer(waiting, 503));
    await screen.findByText('a.txt');
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'b.txt')] } });
    const reads = () => mockFetchWithAuth.mock.calls.filter(([url]) => /\/files\?/.test(String(url)) && !String(url).includes('limit=5000')).length;
    const before = reads();
    expect(await screen.findByText(said)).toBeInTheDocument();
    await waitFor(() => expect(reads()).toBe(before + 1));
  });
});

describe('FileManager and an agent that stopped while it worked', () => {
  // What the API answers for "agent restarted while command was running".
  const stopped = { error: "The device didn't respond in time. The operation may have completed — refresh to verify before retrying.", code: 'AGENT_TIMEOUT', unverified: true };
  const listings = () => mockFetchWithAuth.mock.calls.filter(([url]) => /\/files\?/.test(String(url)) && !String(url).includes('limit=5000')).length;

  it.each(['Copy to', 'Move to', 'Delete'] as const)('%s: is not called failed, the folder is read again, and nothing stays picked', async (label) => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')] }, () => answer({ results: [{ sourcePath: '/srv/a.txt', path: '/srv/a.txt', status: 'failure', ...stopped }] }));
    await pick('a.txt');
    let before = 0;
    if (label === 'Delete') {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      before = listings();
      fireEvent.click(await screen.findByRole('button', { name: 'Move To Trash' }));
    } else {
      await run(label);
      before = listings();
    }
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(/not known.*Check the folder/);
    expect(errorToasts()[0].message).not.toMatch(/fail|could not/i);
    await waitFor(() => expect(listings()).toBeGreaterThan(before));
    // The same click must not run it twice.
    await waitFor(() => expect(screen.queryByRole('button', { name: /move to|copy to/i })).toBeNull());
  });
});

describe('FileManager and a folder of the same name in the target', () => {
  const folder = (path: string, name = path.split(/[\\/]/).pop()!, more = {}) => ({ name, path, type: 'directory', ...more });
  const done = () => answer({ results: [{ status: 'success' }] });
  const pickAll = async (...names: string[]) => {
    await screen.findByText(names[0]!);
    // The box of the row: a click on the name of a folder opens it.
    names.forEach((name) => fireEvent.click(screen.getByText(name).closest('tr')!.querySelector('[role="checkbox"]')!));
  };
  const run = async (action: 'Copy to' | 'Move to') => {
    const picker = await openPicker(action);
    fireEvent.click(await picker.findByText('Target'));
    await waitFor(() => expect(selectFolder()).toBeEnabled());
    fireEvent.click(selectFolder());
  };
  const sent = () => posted().body.items.map((item: { sourcePath: string }) => item.sourcePath);

  it('Move to: leaves it out, names it, and moves the rest', async () => {
    target = () => answer({ data: [folder('/srv/Target/docs')] });
    open('/srv', { path: '/srv', data: [folder('/srv/docs'), file('/srv/a.txt')] }, done);
    await pickAll('docs', 'a.txt');
    await run('Move to');
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent()).toEqual(['/srv/a.txt']);
    expect(errorToasts()).toEqual([expect.objectContaining({ message: expect.stringMatching(/^Not moved.*folder of the same name/), detail: 'docs' })]);
    expect(screen.queryByTestId('replace-names-list')).toBeNull();
  });

  it('Move to: sends nothing when nothing else was chosen', async () => {
    target = () => answer({ data: [folder('C:\\Data\\Target\\Docs')] });
    open('C:\\Data', { path: 'C:\\Data', data: [folder('C:\\Data\\docs')] }, done);
    await pickAll('docs');
    await run('Move to');
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].detail).toBe('docs');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posts()).toHaveLength(0);
    expect(screen.queryByTestId('replace-names-list')).toBeNull();
  });

  it('Move to: takes a composed and a decomposed letter for one on macOS', async () => {
    target = () => answer({ data: [folder('/Users/ann/Target/cafe\u0301')] });
    open('/Users/ann', { path: '/Users/ann', data: [folder('/Users/ann/caf\u00e9')] }, done, 'macos');
    await pickAll('caf\u00e9');
    await run('Move to');
    await waitFor(() => expect(errorToasts()).toHaveLength(1));
    expect(errorToasts()[0].message).toMatch(/^Not moved/);
    expect(screen.queryByTestId('replace-names-list')).toBeNull();
  });

  it('Move to: asks about the files only, and says what is true for a move', async () => {
    target = () => answer({ data: [folder('/srv/Target/docs'), file('/srv/Target/a.txt')] });
    open('/srv', { path: '/srv', data: [folder('/srv/docs'), file('/srv/a.txt')] }, done);
    await pickAll('docs', 'a.txt');
    await run('Move to');
    expect(await screen.findByTestId('replace-names-list')).toHaveTextContent(/^a\.txt$/);
    const dialog = screen.getByTestId('replace-names-list').closest('[role="dialog"]')!;
    expect(dialog).toHaveTextContent(/A folder is not moved onto an existing folder of the same name/);
    expect(dialog).not.toHaveTextContent(/merged/);
    fireEvent.click(screen.getByTestId('replace-names-replace'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent()).toEqual(['/srv/a.txt']);
  });

  it('Copy to: asks, says that folders are merged, and sends the folder', async () => {
    target = () => answer({ data: [folder('/srv/Target/docs')] });
    open('/srv', { path: '/srv', data: [folder('/srv/docs')] }, done);
    await pickAll('docs');
    await run('Copy to');
    expect(await screen.findByTestId('replace-names-list')).toHaveTextContent(/^docs$/);
    expect(screen.getByText(/Folders can be merged/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('replace-names-replace'));
    await waitFor(() => expect(sent()).toEqual(['/srv/docs']));
  });

  it('an upload says nothing about folders', async () => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')] }, done);
    await screen.findByText('a.txt');
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['x'], 'a.txt')] } });
    const dialog = (await screen.findByTestId('replace-names-list')).closest('[role="dialog"]')!;
    expect(dialog).toHaveTextContent(/cannot be brought back/);
    expect(dialog).not.toHaveTextContent(/folders/i);
  });

  it.each([
    ['another case on Linux', '/srv', [folder('/srv/docs')], [folder('/srv/Target/Docs')], 0],
    ['a Finder alias in the target, which is a file', '/Users/ann', [folder('/Users/ann/docs')], [folder('/Users/ann/Target/docs', 'docs', { isAlias: true })], 1],
    ['a chosen Finder alias, which is a file', '/Users/ann', [folder('/Users/ann/docs', 'docs', { isAlias: true })], [folder('/Users/ann/Target/docs')], 1],
    ['a file in the target', '/srv', [folder('/srv/docs')], [file('/srv/Target/docs')], 1],
    ['another case on macOS, where a volume can tell it apart', '/Users/ann', [folder('/Users/ann/docs')], [folder('/Users/ann/Target/Docs')], 1],
    ['a name that macOS may tell apart', '/Users/ann', [folder('/Users/ann/ılık')], [folder('/Users/ann/Target/ilik')], 1],
    ['a name that Windows may tell apart', 'C:\\Data', [folder('C:\\Data\\Straße', 'Straße')], [folder('C:\\Data\\Target\\strasse')], 1],
  ])('Move to: is not left out for %s', async (_label, path, data, there, questions) => {
    target = () => answer({ data: there });
    open(path, { path, data }, done, path.startsWith('/Users') ? 'macos' : undefined);
    await pickAll(data[0]!.name);
    await run('Move to');
    if (questions) fireEvent.click(await screen.findByTestId('replace-names-replace'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent()).toEqual([data[0]!.path]);
  });
});

describe('FileManager and links in a folder', () => {
  it('says how many links a copy left out, in a message and in the Activity list', async () => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt'), file('/srv/b.txt')] }, () => answer({ results: [
      { sourcePath: '/srv/a.txt', status: 'success', skippedLinks: 2 }, { sourcePath: '/srv/b.txt', status: 'success' },
    ] }));
    await pick('a.txt');
    await run('Copy to');
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: 'Links are not copied. Left out: 2.' })));
    expect(errorToasts()).toHaveLength(0);
    expect(await screen.findByText(/a\.txt: .*Left out: 2/)).toBeInTheDocument();
  });

  it('says nothing about links when none was left out', async () => {
    open('/srv', { path: '/srv', data: [file('/srv/a.txt')] }, () => answer({ results: [{ sourcePath: '/srv/a.txt', status: 'success' }] }));
    await pick('a.txt');
    await run('Copy to');
    await waitFor(() => expect(posts()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockShowToast).not.toHaveBeenCalled();
  });
});

describe('FileManager and a backslash in a name', () => {
  it.each(['Copy to', 'Move to'] as const)('%s: on Linux it is a character like the rest and is sent as it is', async (label) => {
    const source = '/srv/logs\\old.txt';
    open('/srv', { path: '/srv', data: [file(source, 'logs\\old.txt')] }, () => answer({ results: [{ status: 'success' }] }));
    await pick('logs\\old.txt');
    await run(label);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posted().body).toEqual({ items: [{ sourcePath: source, destPath: '/srv/Target/logs\\old.txt' }] });
  });
});

describe('FileManager records a purge that left something', () => {
  const trash = [{ ...file('/srv/a.txt'), trashId: 't-1', originalPath: '/srv/a.txt', deletedAt: '2026-04-11T10:00:00Z', isDirectory: false, sizeBytes: 1 }];
  const empty = async (answered: object) => {
    open('/srv', { path: '/srv', data: trash }, () => answer(answered));
    await waitFor(() => expect(mockFetchWithAuth).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }));
    fireEvent.click(await screen.findByText('Empty Trash'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Empty Trash' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
  };

  it('as one entry with the item and the reason, and the list opens', async () => {
    await empty({ success: true, purged: 0, errors: ['t-1: directory not empty'] });
    expect(await screen.findByText('File Activity')).toBeInTheDocument();
    expect(screen.getAllByText('Purge')).toHaveLength(1);
    expect(screen.getAllByText('Failed')).toHaveLength(1);
    expect(screen.getAllByTitle(/could not be deleted permanently[^]*a\.txt: directory not empty/).length).toBeGreaterThan(0);
  });

  it('and says so in the trash also after it was closed and opened again', async () => {
    await empty({ success: true, purged: 0, errors: ['t-1: directory not empty'] });
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('/srv/a.txt: directory not empty');
  });

  it('and records none when nothing was left', async () => {
    await empty({ success: true, purged: 1 });
    await screen.findByText('Empty Trash');
    expect(screen.queryByText('File Activity')).toBeNull();
  });
});

describe('FileManager records a restore as what it was', () => {
  it('a restore that failed for one item: failed, with the item and the reason, and the list opens', async () => {
    const trash = [{ ...file('/srv/a.txt'), trashId: 't-1', originalPath: '/srv/a.txt', deletedAt: '2026-04-11T10:00:00Z', isDirectory: false, sizeBytes: 1 }];
    open('/srv', { path: '/srv', data: trash }, () => answer({ results: [{ trashId: 't-1', status: 'failure', error: 'destination exists' }] }));
    await waitFor(() => expect(mockFetchWithAuth).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select a.txt' }));
    fireEvent.click(screen.getByText(/Restore Selected/));
    expect(await screen.findByText('File Activity')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.queryByText('Success')).toBeNull();
    expect(screen.getAllByTitle('a.txt: destination exists').map((el) => el.textContent)).toContain('a.txt: destination exists');
  });
});
