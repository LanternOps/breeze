import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState, type ComponentProps } from 'react';
import TrashView, { type PurgeNote } from './TrashView';
import { UnverifiedOperationError } from './fileOperations';
import { expectReadable } from '../../testUtils/themeContrast';

const mockListTrash = vi.fn();
const mockRestoreFromTrash = vi.fn();
const mockPurgeTrash = vi.fn();

vi.mock('./fileOperations', async () => {
  const actual = await vi.importActual<typeof import('./fileOperations')>('./fileOperations');
  return {
    ...actual,
    listTrash: (...args: unknown[]) => mockListTrash(...args),
    restoreFromTrash: (...args: unknown[]) => mockRestoreFromTrash(...args),
    purgeTrash: (...args: unknown[]) => mockPurgeTrash(...args),
  };
});

/** The trash as the file manager holds it. */
function Trash(props: Omit<ComponentProps<typeof TrashView>, 'purgeNotes' | 'onPurgeNotes'>) {
  const [notes, setNotes] = useState<PurgeNote[]>([]);
  return <TrashView {...props} purgeNotes={notes} onPurgeNotes={setNotes} />;
}

const twoItems = [
  {
    originalPath: '/tmp/one.txt',
    trashId: 'trash-1',
    deletedAt: '2026-04-11T10:00:00Z',
    deletedBy: 'me',
    isDirectory: false,
    sizeBytes: 10,
  },
  {
    originalPath: '/tmp/two.txt',
    trashId: 'trash-2',
    deletedAt: '2026-04-11T10:00:00Z',
    deletedBy: 'me',
    isDirectory: false,
    sizeBytes: 10,
  },
];

function seed() {
  // Use mockResolvedValueOnce so tests that queue additional Once responses
  // (e.g. for the post-restore fetchTrash call) consume them in FIFO order.
  // A default fallback ensures extra calls (e.g. inline error recovery) also work.
  mockListTrash.mockResolvedValueOnce({ items: twoItems, truncated: false });
  mockListTrash.mockResolvedValue({ items: twoItems, truncated: false });
}

describe('TrashView restore outcomes', () => {
  beforeEach(() => {
    mockListTrash.mockReset();
    mockRestoreFromTrash.mockReset();
    mockPurgeTrash.mockReset();
    seed();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['cannot be read either', () => mockListTrash.mockRejectedValue(new Error('Device unreachable')), 'Device unreachable'],
    ['is empty', () => mockListTrash.mockResolvedValue({ items: [], truncated: false }), '^Empty$'],
  ])('says that emptying may still happen when the trash %s', async (_case, then, shown) => {
    mockPurgeTrash.mockImplementation(async () => {
      then();
      throw new UnverifiedOperationError('not known, may still happen');
    });
    render(<Trash deviceId="dev-1" onRestore={() => {}} onPurgeLeft={() => {}} />);
    await screen.findByText('/tmp/one.txt');
    fireEvent.click(screen.getByRole('button', { name: 'Empty Trash' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Empty Trash' }));
    expect(await screen.findByText(new RegExp(shown))).toBeInTheDocument();
    expect(screen.getByText('not known, may still happen').className).toMatch(/text-warning-ink/);
  });

  it.each([
    ['a result without its id', twoItems, {}, 'one.txt: the folder is protected'],
    ['an item without a file name', [{ ...twoItems[0]!, originalPath: '/' }], { trashId: 'trash-1' }, '/: the folder is protected'],
  ])('names what could not be restored: %s', async (_case, items, over, line) => {
    mockListTrash.mockReset();
    mockListTrash.mockResolvedValue({ items, truncated: false });
    mockRestoreFromTrash.mockResolvedValue({ results: [{ status: 'failure', error: 'the folder is protected', ...over }] });
    render(<Trash deviceId="dev-1" onRestore={() => {}} onPurgeLeft={() => {}} />);
    fireEvent.click((await screen.findAllByRole('checkbox'))[0]!);
    fireEvent.click(screen.getByText(/Restore Selected/));
    const told = await screen.findByText(/could not be restored/);
    expect(told.textContent!.split('\n')[1]).toBe(line);
  });

  it('reads the trash again and does not say "failed" when nobody knows the outcome', async () => {
    mockRestoreFromTrash.mockRejectedValueOnce(new UnverifiedOperationError('may have been made'));
    render(<Trash deviceId="dev-1" onRestore={() => {}} onPurgeLeft={() => {}} />);
    await screen.findByText('/tmp/one.txt');
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByText(/Restore Selected/));
    expect((await screen.findByText('may have been made')).className).toMatch(/text-warning-ink/);
    expect(mockListTrash).toHaveBeenCalledTimes(2);
  });

  it('shows an amber warning when restore results are all unverified', async () => {
    mockRestoreFromTrash.mockResolvedValueOnce({
      results: [
        { trashId: 'trash-1', status: 'failure', error: 'timed out', unverified: true },
        { trashId: 'trash-2', status: 'failure', error: 'timed out', unverified: true },
      ],
    });

    render(<Trash deviceId="dev-1" onRestore={() => {}} onPurgeLeft={() => {}} />);
    await screen.findByText('/tmp/one.txt');

    // Select all via header checkbox
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]);
    fireEvent.click(screen.getByText(/Restore Selected/));

    const banner = await screen.findByText(/2 items were not confirmed by the device/);
    expect(banner.className).toMatch(/text-warning-ink/);
  });

  it('shows a red error banner with counts on mixed failure + unverified', async () => {
    mockRestoreFromTrash.mockResolvedValueOnce({
      results: [
        { trashId: 'trash-1', status: 'failure', error: 'permission denied' },
        { trashId: 'trash-2', status: 'failure', error: 'timed out', unverified: true },
      ],
    });

    render(<Trash deviceId="dev-1" onRestore={() => {}} onPurgeLeft={() => {}} />);
    await screen.findByText('/tmp/one.txt');

    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]);
    fireEvent.click(screen.getByText(/Restore Selected/));

    await waitFor(() => {
      expect(screen.getByText(/1 item could not be restored/)).toBeInTheDocument();
      expect(screen.getByText(/1 item was not confirmed by the device/)).toBeInTheDocument();
    });
  });

  it('does not show any banner on fully successful restore', async () => {
    mockRestoreFromTrash.mockResolvedValueOnce({
      results: [
        { trashId: 'trash-1', status: 'success', restoredPath: '/tmp/one.txt' },
        { trashId: 'trash-2', status: 'success', restoredPath: '/tmp/two.txt' },
      ],
    });
    mockListTrash.mockResolvedValueOnce({ items: [], truncated: false });

    render(<Trash deviceId="dev-1" onRestore={() => {}} onPurgeLeft={() => {}} />);
    await screen.findByText('/tmp/one.txt');

    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]);
    fireEvent.click(screen.getByText(/Restore Selected/));

    await waitFor(() => {
      expect(screen.queryByText(/failed/i)).toBeNull();
      expect(screen.queryByText(/not confirmed/)).toBeNull();
    });
  });

  it('names the whole trash when it is emptied', async () => {
    mockListTrash.mockResolvedValue({ items: twoItems, truncated: false });
    mockPurgeTrash.mockResolvedValue({ success: true });
    render(<Trash deviceId="dev-1" onRestore={vi.fn()} onPurgeLeft={vi.fn()} />);
    fireEvent.click(await screen.findByText('Empty Trash'));
    const buttons = await screen.findAllByRole('button', { name: /Empty Trash/ });
    fireEvent.click(buttons.at(-1)!);
    await waitFor(() => expect(mockPurgeTrash).toHaveBeenCalledWith('dev-1', 'all', expect.any(String), expect.any(String)));
  });
});

describe('TrashView says what the device could not do', () => {
  const [one, two] = twoItems;
  const onPurgeLeft = vi.fn();
  beforeEach(() => {
    onPurgeLeft.mockReset();
    mockListTrash.mockReset().mockResolvedValue({ items: twoItems, truncated: false });
    mockRestoreFromTrash.mockReset();
    mockPurgeTrash.mockReset();
  });

  const open = async (onRestore = vi.fn()) => {
    render(<Trash deviceId="dev-1" onRestore={onRestore} onPurgeLeft={onPurgeLeft} />);
    await screen.findByText(one!.originalPath);
    return onRestore;
  };
  const restoreAll = () => {
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    fireEvent.click(screen.getByText(/Restore Selected/));
  };

  it.each([
    ['all of it done', [{ trashId: one!.trashId, status: 'success' }, { trashId: two!.trashId, status: 'success' }],
      { result: 'success', error: undefined }],
    ['a part failed', [{ trashId: one!.trashId, status: 'success' }, { trashId: two!.trashId, status: 'failure', error: 'destination exists' }],
      { result: 'failure', error: 'two.txt: destination exists' }],
    ['a part unknown', [{ trashId: one!.trashId, status: 'success' }, { trashId: two!.trashId, status: 'failure', unverified: true, error: 'timed out' }],
      { result: 'unverified', error: 'two.txt: timed out' }],
  ])('a restore with %s is told as what it was', async (_case, results, outcome) => {
    mockRestoreFromTrash.mockResolvedValue({ results });
    const onRestore = await open();
    restoreAll();
    await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(1));
    expect(onRestore).toHaveBeenCalledWith({ paths: [one!.originalPath, two!.originalPath], ...outcome });
    if (outcome.error) expect(await screen.findByText(new RegExp(outcome.error))).toBeInTheDocument();
  });

  it.each([
    ['refused', new Error('The device is offline.'), 'failure'],
    ['not answered', new UnverifiedOperationError('not known'), 'unverified'],
  ])('a restore that was %s is told too', async (_case, error, result) => {
    mockRestoreFromTrash.mockRejectedValue(error);
    const onRestore = await open();
    restoreAll();
    await waitFor(() => expect(onRestore).toHaveBeenCalledWith({
      paths: [one!.originalPath, two!.originalPath], result, error: error.message,
    }));
  });

  const purge = async (label: RegExp) => {
    fireEvent.click(screen.getByRole('button', { name: label }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getAllByRole('button').at(-1)!);
  };

  it('names what could not be deleted for good, with the reason of the device', async () => {
    mockPurgeTrash.mockResolvedValue({ success: true, purged: 1, errors: ['trash-2: access is denied'] });
    await open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    await purge(/^Delete Permanently/);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('1 item could not be deleted permanently.');
    expect(alert).toHaveTextContent('/tmp/two.txt: access is denied');
    expect(alert).not.toHaveTextContent('one.txt');
  });

  it('counts those the device does not name, and tells a name with a colon apart', async () => {
    const colon = { ...two!, trashId: 'trash-2: b', originalPath: '/tmp/2: b' };
    mockListTrash.mockResolvedValue({ items: [one, two, colon], truncated: false });
    mockPurgeTrash.mockResolvedValue({ success: true, purged: 0, errors: ['trash-2: b: busy'] });
    await open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    await purge(/^Delete Permanently/);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('3 items could not be deleted permanently.');
    expect(alert).toHaveTextContent('/tmp/2: b: busy');
    expect(alert).toHaveTextContent('The device does not name 2 of them.');
  });

  it('emptying the trash names what is left, also what was not in the list', async () => {
    mockPurgeTrash.mockResolvedValue({ success: true, purged: 7, errors: ['trash-1: in use', '99-old.log: in use'] });
    await open();
    await purge(/^Empty Trash/);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('/tmp/one.txt: in use');
    expect(alert).toHaveTextContent('99-old.log: in use');
  });

  it('emptying the trash counts what is still in it when the device names only a part', async () => {
    mockPurgeTrash.mockResolvedValue({ success: true, purged: 7, errors: ['trash-1: in use'] });
    await open();
    await purge(/^Empty Trash/);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('2 items could not be deleted permanently.');
    expect(alert).toHaveTextContent('The device does not name 1 of them.');
  });

  it('says that the outcome is not known when the device did not report a count', async () => {
    mockPurgeTrash.mockResolvedValue({ success: true, warning: 'Could not confirm purge count from agent' });
    await open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    await purge(/^Delete Permanently/);
    expect(await screen.findByText(/not known whether the change was made/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  describe('what a purge left behind', () => {
    const left = { success: true, purged: 1, errors: ['trash-1: directory not empty'] };
    const readAgain = async () => {
      const reads = mockListTrash.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(mockListTrash).toHaveBeenCalledTimes(reads + 1));
      await screen.findByText('Empty');
    };

    it('stays on screen when the list no longer holds the item, until it is closed', async () => {
      mockPurgeTrash.mockResolvedValue(left);
      await open();
      mockListTrash.mockResolvedValue({ items: [], truncated: false });
      await purge(/^Empty Trash/);
      expect(await screen.findByRole('alert')).toHaveTextContent('/tmp/one.txt: directory not empty');
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();

      await readAgain();
      expect(screen.getByRole('alert')).toHaveTextContent('/tmp/one.txt: directory not empty');
      expect(screen.getByRole('alert')).toHaveTextContent(/may still be on the device/);

      fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText('Empty')).toBeInTheDocument();
    });

    it('leaves a way to empty the trash again when the list shows nothing', async () => {
      mockPurgeTrash.mockResolvedValueOnce(left).mockResolvedValueOnce({ success: true, purged: 1 });
      await open();
      mockListTrash.mockResolvedValue({ items: [], truncated: false });
      await purge(/^Empty Trash/);
      await screen.findByText('Empty');
      await purge(/^Empty Trash/);
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(mockPurgeTrash).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('button', { name: /^Empty Trash/ })).toBeNull();
    });

    it('keeps what an earlier purge left when a later one leaves something else, and names a repeated one once', async () => {
      mockPurgeTrash
        .mockResolvedValueOnce({ success: true, purged: 0, errors: ['trash-1: in use'] })
        .mockResolvedValueOnce({ success: true, purged: 0, errors: ['trash-2: in use'] })
        .mockResolvedValueOnce({ success: true, purged: 0, errors: ['trash-2: still in use'] });
      await open();
      for (const name of ['one.txt', 'two.txt', 'two.txt']) {
        fireEvent.click(await screen.findByRole('checkbox', { name: `Select ${name}` }));
        const calls = mockPurgeTrash.mock.calls.length;
        await purge(/^Delete Permanently/);
        await waitFor(() => expect(mockPurgeTrash).toHaveBeenCalledTimes(calls + 1));
        await screen.findByRole('alert');
        await screen.findByRole('checkbox', { name: `Select ${name}` });
      }
      const alert = screen.getByRole('alert');
      await waitFor(() => expect(alert).toHaveTextContent('/tmp/two.txt: still in use'));
      expect(alert).toHaveTextContent('/tmp/one.txt: in use');
      expect(alert.textContent!.match(/two\.txt/g)).toHaveLength(1);
      expect(alert.textContent!.match(/may still be on the device/g)).toHaveLength(1);
    });

    it('goes when the trash was emptied again and nothing was left', async () => {
      mockPurgeTrash.mockResolvedValueOnce(left).mockResolvedValueOnce({ success: true, purged: 2 });
      await open();
      await purge(/^Empty Trash/);
      await screen.findByRole('alert');
      await purge(/^Empty Trash/);
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    });

    it('stays when emptying again was refused', async () => {
      mockPurgeTrash.mockResolvedValueOnce(left).mockRejectedValueOnce(new Error('The device is offline.'));
      await open();
      await purge(/^Empty Trash/);
      await screen.findByRole('alert');
      await purge(/^Empty Trash/);
      await screen.findByText('The device is offline.');
      expect(screen.getByText(/one\.txt: directory not empty/)).toBeInTheDocument();
    });

    it('gives no exact number when the device named as many as it names at most', async () => {
      mockPurgeTrash.mockResolvedValue({ success: true, purged: 3, errors: Array.from({ length: 32 }, (_, i) => `id-${i}: in use`) });
      await open();
      await purge(/^Empty Trash/);
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('At least 32 items could not be deleted permanently.');
      expect(alert).toHaveTextContent('The device names at most 32 items.');
    });

    it('is told once, for the Activity list', async () => {
      mockPurgeTrash.mockResolvedValue(left);
      await open();
      await purge(/^Empty Trash/);
      await screen.findByRole('alert');
      expect(onPurgeLeft.mock.calls).toEqual([[{ paths: ['/tmp/one.txt'], error: expect.stringContaining('directory not empty') }]]);
    });
  });

  it('a button beside a failed list reads "Retry", beside anything else "Refresh"', async () => {
    mockRestoreFromTrash.mockResolvedValue({ results: [
      { trashId: one!.trashId, status: 'failure', error: 'destination exists' }, { trashId: two!.trashId, status: 'success' },
    ] });
    await open();
    mockListTrash.mockResolvedValue({ items: [], truncated: false });
    restoreAll();
    expect(await screen.findByRole('alert')).toHaveTextContent('destination exists');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    mockListTrash.mockRejectedValue(new Error('The device is offline.'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('The device is offline.');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('says nothing of the kind when all went', async () => {
    mockPurgeTrash.mockResolvedValue({ success: true, purged: 2 });
    await open();
    await purge(/^Empty Trash/);
    await waitFor(() => expect(mockListTrash).toHaveBeenCalledTimes(2));
    await screen.findByText(one!.originalPath);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onPurgeLeft).not.toHaveBeenCalled();
  });
});

describe('TrashView follows the theme', () => {
  beforeEach(() => {
    mockListTrash.mockReset();
    mockPurgeTrash.mockReset();
  });

  /** Every word on screen, with what is painted under it, measured in both themes. */
  function everyWordIsReadable(root: HTMLElement) {
    const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let words = 0;
    while (nodes.nextNode()) {
      const surfaces: string[] = [];
      let text = '';
      for (let at = nodes.currentNode.parentElement; at && at !== root; at = at.parentElement) {
        // The head is the shared one (stickyTableHead.ts).
        if (at.tagName === 'THEAD') { text = ''; break; }
        const colour = at.className.split(/\s+/).find((c) => /^text-[a-z]+(-[a-z]+)*(-\d+)?$/.test(c) && !/^text-(xs|sm|left|right|center)$/.test(c));
        if (!text) text = colour ?? '';
        surfaces.unshift(at.className.split(/\s+/).filter((c) => c.startsWith('bg-')).join(' '));
      }
      if (!text) continue;
      words += 1;
      expectReadable(nodes.currentNode.textContent ?? '', text, surfaces, ['card']);
    }
    return words;
  }
  const show = () => render(<Trash deviceId="dev-1" onRestore={() => {}} onPurgeLeft={() => {}} />);

  it('with items, one of them chosen', async () => {
    mockListTrash.mockResolvedValue({ items: twoItems, truncated: true });
    const { container } = show();
    fireEvent.click(await screen.findByText('/tmp/one.txt'));
    expect(screen.getByRole('button', { name: /^Restore/ })).toBeInTheDocument();
    expect(everyWordIsReadable(container)).toBeGreaterThan(8);
  });

  it('with what a purge left behind, and with what is not known', async () => {
    mockListTrash.mockResolvedValue({ items: twoItems, truncated: false });
    mockPurgeTrash.mockResolvedValueOnce({ purged: 1, errors: ['trash-1: in use'] });
    const { container } = show();
    await screen.findByText('/tmp/one.txt');
    const empty = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Empty Trash' }));
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Empty Trash' }));
    };
    await empty();
    await screen.findByRole('alert');
    mockPurgeTrash.mockRejectedValueOnce(new UnverifiedOperationError('not known, may still happen'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Empty Trash' })).toBeEnabled());
    await empty();
    await screen.findByText('not known, may still happen');
    expect(everyWordIsReadable(container)).toBeGreaterThan(8);
  });

  it.each([
    ['empty', () => mockListTrash.mockResolvedValue({ items: [], truncated: false }), '^Empty$'],
    ['not readable', () => mockListTrash.mockRejectedValue(new Error('Device unreachable')), 'Device unreachable'],
  ])('%s', async (_state, answer, shown) => {
    answer();
    const { container } = show();
    await screen.findByText(new RegExp(shown, 'i'));
    expect(everyWordIsReadable(container)).toBeGreaterThan(1);
  });
});
