import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';

import SnapshotBrowser from './SnapshotBrowser';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('SnapshotBrowser', () => {
  it('replaces expiry for a protected point', async () => {
    fetchMock.mockImplementation(async input => makeJsonResponse({data: input === '/backup/snapshots' ? [{
      id: 'point', label: 'Complete', seedProtectedSince: '2026-12-18T12:00:00Z', expiresAt: '2024-01-01T00:00:00Z',
    }] : []}));
    render(<SnapshotBrowser />);
    expect(await screen.findByTestId('restore-point-protected')).toHaveTextContent(/expiry date since .*2026/);
    expect(screen.queryByText(/2024/)).toBeNull();
  });

  it('explains a stale browse request', async () => {
    fetchMock.mockImplementation(async input => input === '/backup/snapshots'
      ? makeJsonResponse({data: [{id: 'point', label: 'Earlier'}]})
      : makeJsonResponse({code: 'private_checkpoint'}, false, 409));
    render(<SnapshotBrowser />);
    expect(await screen.findByText(/Choose a complete backup/)).toBeVisible();
  });

  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
    vi.clearAllMocks();
    window.location.hash = '';

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/snapshots' && method === 'GET') {
        return makeJsonResponse({
          data: [
            {
              id: 'snap-1',
              label: 'Nightly Snapshot',
              createdAt: '2026-03-31T00:00:00Z',
              sizeBytes: 1048576,
              fileCount: 5,
              location: 'snapshots/provider-snap-1',
              expiresAt: '2026-04-30T00:00:00Z',
              legalHold: false,
              legalHoldReason: null,
              isImmutable: false,
              immutableUntil: null,
              immutabilityEnforcement: null,
              requestedImmutabilityEnforcement: null,
              immutabilityFallbackReason: null,
            },
          ],
        });
      }

      if (url === '/backup/snapshots/snap-1/browse' && method === 'GET') {
        return makeJsonResponse({
          data: [{ name: 'Documents', path: '/Documents', type: 'directory' }],
          nextCursor: null,
        });
      }

      if (url === '/backup/snapshots/snap-1/browse?dir=%2FDocuments' && method === 'GET') {
        return makeJsonResponse({
          data: [{ name: 'report.txt', path: '/Documents/report.txt', type: 'file', sizeBytes: 1234 }],
          nextCursor: null,
        });
      }

      if (url === '/backup/snapshots/snap-1/legal-hold' && method === 'POST') {
        return makeJsonResponse({
          id: 'snap-1',
          label: 'Nightly Snapshot',
          createdAt: '2026-03-31T00:00:00Z',
          sizeBytes: 1048576,
          fileCount: 5,
          location: 'snapshots/provider-snap-1',
          expiresAt: '2026-04-30T00:00:00Z',
          legalHold: true,
          legalHoldReason: 'Litigation',
          isImmutable: false,
          immutableUntil: null,
          immutabilityEnforcement: null,
          requestedImmutabilityEnforcement: null,
          immutabilityFallbackReason: null,
        });
      }

      return makeJsonResponse({}, false, 404);
    });
  });

  it('keeps an older incomplete backup marked without a matching series', async () => {
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/snapshots') return makeJsonResponse({ data: [
        { id: 'old', deviceId: 'dev', label: 'Old', coverageKind: 'seed_checkpoint', bareMetalRestorable: true },
      ] });
      if (String(input).includes('seed-series')) return makeJsonResponse({}, false);
      return makeJsonResponse({ data: [] });
    });
    render(<SnapshotBrowser />);
    expect(await screen.findByTestId('seed-restore-notice')).toHaveTextContent('Incomplete backup');
    expect(screen.queryByTestId('seed-folders-toggle')).toBeNull();
    expect(screen.queryByTestId('snapshot-bare-metal-ok')).toBeNull();
    expect(screen.getByRole('option', { name: /Old/ })).toHaveTextContent('Incomplete backup');
  });

  it.each(['empty', 'limited', 'error'])('handles a %s folder result even with zero outstanding files', async state => {
    let advanced = false;
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/snapshots') return makeJsonResponse({ data: [
        { id: 'part', deviceId: 'dev', label: 'Earlier', coverageKind: 'seed_checkpoint' },
      ] });
      if (input === '/backup/seed-series?deviceId=dev') return makeJsonResponse({ data: [
        { id: 'series', baseSnapshotDbId: advanced ? 'other' : 'part', outstandingFiles: 0 },
      ] });
      if (input === '/backup/seed-series/series/outstanding') {
        if (state === 'limited') return makeJsonResponse({}, false, 429);
        advanced = state === 'error';
        return makeJsonResponse({ pendingRoots: advanced ? ['/wrong'] : [], pendingRootsTruncated: false });
      }
      return makeJsonResponse({ data: [] });
    });
    render(<SnapshotBrowser />);
    fireEvent.click(await screen.findByTestId('seed-folders-toggle'));
    expect(await screen.findByTestId(`seed-folders-${state}`)).toBeTruthy();
    expect(screen.queryByText('/wrong')).toBeNull();
  });

  it('marks incomplete backups and keeps the newer complete snapshot first', async () => {
    let refreshed = false;
    let attempts = 0;
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/snapshots') return makeJsonResponse({ data: [
        { id: 'new', deviceId: 'dev', label: 'Newest' },
        { id: 'part', deviceId: 'dev', label: 'Earlier', coverageKind: 'seed_checkpoint' },
      ] });
      if (input === '/backup/seed-series/series/outstanding') {
        if (++attempts === 1) return makeJsonResponse({}, false);
        return makeJsonResponse({ pendingRoots: ['/Photos'], pendingRootsTruncated: false });
      }
      if (input === '/backup/seed-series?deviceId=dev') return makeJsonResponse({ data: [
        { baseSnapshotDbId: 'new', lastAdvanceAt: refreshed ? '2026-10-21T10:00:00Z' : null },
        { id: 'series', baseSnapshotDbId: refreshed ? 'other' : 'part', lastAdvanceAt: '2026-10-20T10:00:00Z', outstandingFiles: 7 },
      ] });
      return makeJsonResponse({ data: [] });
    });
    render(<SnapshotBrowser />);
    // The options render before the effect selects the first snapshot. Wait for
    // its details so that initial selection cannot overwrite the change below.
    expect(await screen.findByText('Newest', { selector: ':not(option)' })).toBeVisible();
    const option = screen.getByRole('option', { name: /Earlier.*Incomplete backup/ });
    expect(screen.queryByTestId('seed-restore-notice')).toBeNull();
    fireEvent.change(option.parentElement!, { target: { value: 'part' } });
    expect(await screen.findByText('Files that could not be backed up (7)')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/outstanding'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Folders not yet backed up' }));
    expect(screen.getByTestId('seed-folders-loading')).toBeTruthy();
    expect(await screen.findByTestId('seed-folders-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('seed-folders-toggle'));
    fireEvent.click(screen.getByTestId('seed-folders-toggle'));
    expect(await screen.findByText('/Photos')).toBeTruthy();
    expect(screen.getByTestId('snapshot-browser-restore-link').getAttribute('href')).toContain('part');
    const seriesReads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('seed-series?')).length;
    const before = seriesReads();
    fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
    await waitFor(() => expect(seriesReads()).toBeGreaterThan(before));
    expect(screen.getByTestId('seed-folder')).toHaveTextContent('/Photos');
    expect(attempts).toBe(2);
    refreshed = true;
    fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
    await waitFor(() => expect(screen.queryByTestId('seed-folders-toggle')).toBeNull());
    expect(screen.getByTestId('seed-restore-notice')).toBeTruthy();
    expect(screen.getByRole('option', { name: /Newest/ })).not.toHaveTextContent('Incomplete backup');
  });

  it('renders snapshot protection details for the selected snapshot', async () => {
    render(<SnapshotBrowser />);

    await screen.findByText(/Protection Controls/i);
    expect(screen.getByText(/Protection Controls/i)).toBeTruthy();
    expect(screen.getByText(/Snapshot Details/i)).toBeTruthy();
    expect(screen.getByText(/Use the restore workflow to recover or export files from this snapshot/i)).toBeTruthy();
  });

  it('formats file size and modified time in the file table instead of raw bytes / ISO strings (#9626)', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/snapshots/snap-1/browse?dir=%2FDocuments') {
        return makeJsonResponse({
          data: [{ name: 'big.bin', path: '/Documents/big.bin', type: 'file', sizeBytes: 4823117, modifiedAt: '2026-10-21T01:12:44.000Z' }],
          nextCursor: null,
        });
      }
      return base(input, init);
    });
    render(<SnapshotBrowser />);
    fireEvent.click(await screen.findByText('Documents'));
    const row = (await screen.findByText('big.bin')).closest('tr')!;
    expect(row.textContent).toContain('4.60 MB');
    expect(row.textContent).not.toContain('4823117 B');
    expect(row.textContent).not.toContain('2026-10-21T01:12:44.000Z');
  });

  it('shows integrity status in the snapshot picker and the details card (#9626)', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/snapshots') {
        const res = await base(input, init);
        const payload = await res.json();
        return makeJsonResponse({ data: payload.data.map((row: object) => ({ ...row, integrityStatus: 'unattested' })) });
      }
      return base(input, init);
    });
    render(<SnapshotBrowser />);
    expect(await screen.findByRole('option', { name: /Nightly Snapshot.*Not verified/ })).toBeTruthy();
    expect((await screen.findByTestId('snapshot-integrity-badge')).textContent).toBe('Not verified');
  });

  it('loads only the root level up front and fetches a directory when it is selected (#8230)', async () => {
    render(<SnapshotBrowser />);

    await screen.findByText('Documents');
    const browseCalls = () => fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/browse'));
    expect(browseCalls()).toEqual(['/backup/snapshots/snap-1/browse']);
    expect(screen.queryByText('report.txt')).toBeNull();

    fireEvent.click(screen.getByText('Documents'));

    await screen.findByText('report.txt');
    expect(browseCalls()).toEqual([
      '/backup/snapshots/snap-1/browse',
      '/backup/snapshots/snap-1/browse?dir=%2FDocuments',
    ]);
  });

  it('names the arrow of a folder, and says whether the folder is unfolded and which one is shown (#14905)', async () => {
    const user = userEvent.setup();
    render(<SnapshotBrowser />);
    const arrow = await screen.findByRole('button', { name: 'Subfolders of Documents' });
    const root = screen.getByRole('button', { name: 'Subfolders of Root' });
    expect(root).toHaveAttribute('aria-expanded', 'true');
    expect(arrow).toHaveAttribute('aria-expanded', 'false');

    act(() => arrow.focus());
    await user.keyboard('{Enter}');
    expect(arrow).toHaveAttribute('aria-expanded', 'true');
    expect(document.activeElement).toBe(arrow);

    const folder = screen.getByRole('button', { name: 'Documents' });
    expect(folder).not.toHaveAttribute('aria-current');
    await user.tab();
    expect(document.activeElement).toBe(folder);
    await user.keyboard('{Enter}');
    expect(await screen.findByText('report.txt')).toBeTruthy();
    expect(folder).toHaveAttribute('aria-current', 'true');
    expect(document.querySelectorAll('[aria-current]')).toHaveLength(1);

    act(() => root.focus());
    await user.keyboard('{Enter}');
    expect(root).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Subfolders of Documents' })).toBeNull();
  });

  it('retries a directory whose first load failed when it is selected again (#8230)', async () => {
    const base = fetchMock.getMockImplementation()!;
    let failures = 1;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/snapshots/snap-1/browse?dir=%2FDocuments' && failures-- > 0) {
        return makeJsonResponse({ error: 'boom' }, false, 500);
      }
      return base(input, init);
    });

    render(<SnapshotBrowser />);
    fireEvent.click(await screen.findByText('Documents'));
    await screen.findByTestId('snapshot-files-error');
    expect(screen.queryByText('report.txt')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Documents' }));
    await screen.findByText('report.txt');
    expect(screen.queryByTestId('snapshot-files-error')).toBeNull();
  });

  it('says the files could not be read, not "still processing", and reads them again on Retry (F14)', async () => {
    const base = fetchMock.getMockImplementation()!;
    let broken = true;
    fetchMock.mockImplementation(async (input, init) => (
      broken && String(input).includes('/browse') ? makeJsonResponse({}, false, 500) : base(input, init)
    ));
    render(<SnapshotBrowser />);
    const failed = await screen.findByTestId('snapshot-files-error');
    expect(screen.queryByText(/may still be processing/i)).toBeNull();
    expect(screen.queryByText('No file tree available.')).toBeNull();
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Documents')).toBeTruthy();
    expect(failed).not.toBeInTheDocument();
  });

  it('keeps the error of the open folder while another folder loads (F14)', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/backup/snapshots/snap-1/browse') {
        return makeJsonResponse({ data: [{ name: 'Bad', path: '/Bad', type: 'directory' }, { name: 'Good', path: '/Good', type: 'directory' }] });
      }
      if (url.endsWith('dir=%2FBad')) return makeJsonResponse({}, false, 500);
      if (url.endsWith('dir=%2FGood')) return makeJsonResponse({ data: [{ name: 'Inner', path: '/Good/Inner', type: 'directory' }] });
      return base(input, init);
    });
    render(<SnapshotBrowser />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bad' }));
    await screen.findByTestId('snapshot-files-error');
    const good = screen.getByRole('button', { name: 'Good' });
    fireEvent.click(good.previousElementSibling!);
    await screen.findByRole('button', { name: 'Inner' });
    expect(screen.getByTestId('snapshot-files-error')).toBeTruthy();
  });

  it('tells two backups of one day apart by their time (F25)', async () => {
    fetchMock.mockImplementation(async (input) => (
      String(input) === '/backup/snapshots'
        ? makeJsonResponse({ data: [
            { id: 'a', deviceName: 'SRV01', label: 'Nightly 2026-03-31', createdAt: '2026-03-31T09:10:00Z' },
            { id: 'b', deviceName: 'SRV01', label: 'Nightly 2026-03-31', createdAt: '2026-03-31T10:45:00Z' },
          ] })
        : makeJsonResponse({ data: [] })
    ));
    render(<SnapshotBrowser />);
    const [first, second] = [...(await screen.findByLabelText<HTMLSelectElement>('Snapshot')).options];
    expect(first.textContent).toMatch(/^Nightly 2026-03-31 — .*:10/);
    expect(second.textContent).toMatch(/:45/);
  });

  it('points the restore-workflow copy at the Restore tab, carrying the active snapshot (#6349, #6456)', async () => {
    render(<SnapshotBrowser />);

    await screen.findByText(/Protection Controls/i);
    const link = screen.getByTestId('snapshot-browser-restore-link');
    expect(link.tagName).toBe('A');
    // No files are checked off, but the snapshot currently being browsed is
    // still carried across (#6456) so the wizard opens on the right snapshot.
    expect(link.getAttribute('href')).toBe('#restore?snapshot=snap-1');
  });

  it('carries the selected snapshot id + checked files into the restore-workflow link (#6456)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/snapshots' && method === 'GET') {
        return makeJsonResponse({
          data: [
            {
              id: 'snap-1',
              label: 'Nightly Snapshot',
              createdAt: '2026-03-31T00:00:00Z',
              sizeBytes: 1048576,
              fileCount: 5,
              location: 'snapshots/provider-snap-1',
              expiresAt: '2026-04-30T00:00:00Z',
              legalHold: false,
              legalHoldReason: null,
              isImmutable: false,
              immutableUntil: null,
              immutabilityEnforcement: null,
              requestedImmutabilityEnforcement: null,
              immutabilityFallbackReason: null,
            },
          ],
        });
      }

      if (url === '/backup/snapshots/snap-1/browse' && method === 'GET') {
        return makeJsonResponse({
          data: [
            { name: 'report.txt', path: '/report.txt', type: 'file', sizeBytes: 1234 },
          ],
        });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<SnapshotBrowser />);

    await screen.findByText('report.txt');
    // `findByText` resolves as soon as the browse-load commit reaches the DOM,
    // but that same commit also schedules SnapshotBrowser's selection-reset
    // effect (keyed on the newly-loaded tree id — see the comment above
    // `restoreLinkSnapshotId` in SnapshotBrowser.tsx). That effect is a
    // passive effect and isn't guaranteed to have run yet: under CI load it
    // can still be pending here, and if it fires *after* the click below it
    // clobbers the selection an instant after it was set. Flushing a
    // macrotask first lets that effect settle before we interact, so the
    // click always lands after the reset instead of racing it. Confirmed as
    // the real failure mode from CI (run 36269173200, attempt 1): the
    // captured href was `#restore?snapshot=snap-1` with no `paths=` at all —
    // the click never stuck.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click(screen.getByLabelText('Select report.txt'));

    const link = screen.getByTestId('snapshot-browser-restore-link');
    const href = link.getAttribute('href') ?? '';
    expect(href).toContain('#restore?');
    expect(href).toContain('snapshot=snap-1');
    expect(href).toContain('paths=');
    expect(decodeURIComponent(href)).toContain('/report.txt');
  });

  describe('folder selection (#9628)', () => {
    const arrangeFolderTree = (fileCount: number) => {
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        const method = (init as RequestInit | undefined)?.method ?? 'GET';
        if (url === '/backup/snapshots' && method === 'GET') {
          return makeJsonResponse({
            data: [{ id: 'snap-1', label: 'Nightly Snapshot', createdAt: '2026-03-31T00:00:00Z', sizeBytes: 1, fileCount: 5 }],
          });
        }
        if (url === '/backup/snapshots/snap-1/browse' && method === 'GET') {
          return makeJsonResponse({
            data: [
              { name: 'Finance', path: '/Finance', type: 'directory', fileCount },
              { name: 'top.txt', path: '/top.txt', type: 'file', sizeBytes: 1 },
            ],
          });
        }
        return makeJsonResponse({}, false, 404);
      });
    };

    const settle = async () => {
      await screen.findByText('top.txt');
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    it('lists subfolders with a checkbox and file count, and carries a checked folder into the restore link', async () => {
      arrangeFolderTree(7);
      render(<SnapshotBrowser />);
      await settle();

      expect(screen.getByText('7 files')).toBeTruthy();
      fireEvent.click(screen.getByLabelText('Select folder Finance'));

      const href = screen.getByTestId('snapshot-browser-restore-link').getAttribute('href') ?? '';
      expect(decodeURIComponent(href)).toContain('/Finance');
      expect((screen.getByLabelText('Select folder Finance') as HTMLInputElement).checked).toBe(true);
    });

    const finance = () => screen.getByLabelText('Select folder Finance') as HTMLInputElement;
    const ask = async () => {
      render(<SnapshotBrowser />);
      await settle();
      fireEvent.click(finance());
      return screen.findByTestId('snapshot-large-folder-dialog');
    };

    it('asks before selecting a folder over 1,000 files, with its name and the number, and honours a refusal', async () => {
      arrangeFolderTree(2500);
      const question = await ask();
      expect(question).toHaveTextContent('Select the folder Finance?');
      expect(question).toHaveTextContent('about 2,500 files');
      expect(finance().checked).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('snapshot-large-folder-dialog')).toBeNull());
      expect(finance().checked).toBe(false);
    });

    it('selects the large folder once that is confirmed', async () => {
      arrangeFolderTree(2500);
      await ask();
      fireEvent.click(screen.getByTestId('snapshot-large-folder-confirm'));
      expect(finance().checked).toBe(true);
      expect(decodeURIComponent(screen.getByTestId('snapshot-browser-restore-link').getAttribute('href') ?? '')).toContain('/Finance');
    });

    it('selects nothing when another backup is opened while the question stands', async () => {
      arrangeFolderTree(2500);
      const base = fetchMock.getMockImplementation()!;
      const snapshot = (id: string) => ({ id, label: id, createdAt: '2026-03-31T00:00:00Z', sizeBytes: 1, fileCount: 5 });
      fetchMock.mockImplementation(async (input, init) => (String(input) === '/backup/snapshots'
        ? makeJsonResponse({ data: [snapshot('snap-1'), snapshot('snap-2')] })
        : base(String(input).replace('snap-2', 'snap-1'), init)));
      await ask();
      const confirm = screen.getByTestId('snapshot-large-folder-confirm');
      fireEvent.change(document.getElementById('snapshot-browser-picker')!, { target: { value: 'snap-2' } });
      expect(screen.queryByTestId('snapshot-large-folder-dialog')).toBeNull();
      fireEvent.click(confirm);
      await settle();
      // The same folder is in this backup too: the question for the other one does not come back.
      expect(finance().checked).toBe(false);
      expect(screen.queryByTestId('snapshot-large-folder-dialog')).toBeNull();
    });

    it('selects nothing when the folder is left while the question stands', async () => {
      arrangeFolderTree(2500);
      await ask();
      const confirm = screen.getByTestId('snapshot-large-folder-confirm');
      fireEvent.click(screen.getByText('Finance', { selector: 'button' }));
      expect(screen.queryByTestId('snapshot-large-folder-dialog')).toBeNull();
      fireEvent.click(confirm);
      fireEvent.click(screen.getByText('Root', { selector: 'button' }));
      await settle();
      expect(finance().checked).toBe(false);
      expect(screen.queryByTestId('snapshot-large-folder-dialog')).toBeNull();
    });

  });

  it('applies legal hold for the selected snapshot', async () => {
    render(<SnapshotBrowser />);

    await screen.findByText(/Protection Controls/i);
    fireEvent.change(screen.getByLabelText(/Reason/i), { target: { value: 'Litigation' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply legal hold/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/backup/snapshots/snap-1/legal-hold',
      expect.objectContaining({ method: 'POST' }),
    ));
    await screen.findByText(/Legal hold applied/i);
  });

  it('says before the action that provider immutability cannot be undone, and asks (F26)', async () => {
    render(<SnapshotBrowser />);
    await screen.findByText(/Protection Controls/i);
    expect(screen.queryByTestId('snapshot-provider-note')).toBeNull();
    fireEvent.change(screen.getByLabelText('Immutability enforcement'), { target: { value: 'provider' } });
    expect(screen.getByTestId('snapshot-provider-note')).toHaveTextContent('cannot be released from Breeze');
    fireEvent.change(screen.getByLabelText(/^Reason/i), { target: { value: 'Audit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply immutability' }));

    const dialog = screen.getByTestId('snapshot-protection-dialog');
    expect(dialog).toHaveTextContent(/cannot be deleted before/);
    expect(dialog).toHaveTextContent('Provider-enforced immutability cannot be released from Breeze.');
    const sent = () => fetchMock.mock.calls.find(([url]) => url === '/backup/snapshots/snap-1/immutability');
    expect(sent()).toBeUndefined();
    fireEvent.click(screen.getByTestId('snapshot-protection-confirm'));
    await waitFor(() => expect(sent()).toBeTruthy());
    expect(JSON.parse(sent()![1]!.body as string)).toEqual({ reason: 'Audit', immutableDays: 30, enforcement: 'provider' });
  });

  const withSnapshot = (change: object) => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const response = await base(input, init);
      if (String(input) !== '/backup/snapshots') return response;
      const payload = await response.json();
      return makeJsonResponse({ data: payload.data.map((s: object) => ({ ...s, ...change })) });
    });
  };

  it('extends a provider lock as a provider lock, whatever mode is selected (F26)', async () => {
    withSnapshot({ isImmutable: true, immutableUntil: '2027-05-01T00:00:00.000Z', immutabilityEnforcement: 'provider' });
    render(<SnapshotBrowser />);
    await screen.findByText(/Protection Controls/i);
    fireEvent.change(screen.getByLabelText(/^Reason/i), { target: { value: 'Audit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Extend immutability' }));
    expect(screen.getByTestId('snapshot-protection-dialog')).toHaveTextContent('cannot be released from Breeze');
    fireEvent.click(screen.getByTestId('snapshot-protection-confirm'));
    const sent = () => fetchMock.mock.calls.find(([url]) => url === '/backup/snapshots/snap-1/immutability');
    await waitFor(() => expect(sent()).toBeTruthy());
    expect(JSON.parse(sent()![1]!.body as string)).toEqual({ reason: 'Audit', extendUntil: '2027-05-31T00:00:00.000Z', enforcement: 'provider' });
  });

  it('says that immutability set by Breeze can be released here (F26)', async () => {
    render(<SnapshotBrowser />);
    await screen.findByText(/Protection Controls/i);
    fireEvent.change(screen.getByLabelText(/^Reason/i), { target: { value: 'Audit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply immutability' }));
    expect(screen.getByTestId('snapshot-protection-dialog')).toHaveTextContent('unless the immutability is released here first');
  });

  it('asks before it releases a legal hold (F26)', async () => {
    withSnapshot({ legalHold: true });
    render(<SnapshotBrowser />);
    await screen.findByText(/Protection Controls/i);
    fireEvent.change(screen.getByLabelText(/^Reason/i), { target: { value: 'Closed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Release legal hold' }));
    expect(screen.getByTestId('snapshot-protection-dialog')).toHaveTextContent('loses this protection now');
    // Two snapshots of one day can have one name (SB13).
    expect(screen.getByTestId('snapshot-protection-dialog')).toHaveTextContent(/, [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{2}:\d{2} [AP]M loses this protection now/);
    const released = () => fetchMock.mock.calls.some(([url, init]) => url === '/backup/snapshots/snap-1/legal-hold' && init?.method === 'DELETE');
    expect(released()).toBe(false);
    fireEvent.click(screen.getByTestId('snapshot-protection-confirm'));
    await waitFor(() => expect(released()).toBe(true));
  });

  it('shows a fallback warning when provider immutability degrades to application protection', async () => {
    fetchMock.mockImplementationOnce(async () => makeJsonResponse({
      data: [
        {
          id: 'snap-1',
          label: 'Nightly Snapshot',
          createdAt: '2026-03-31T00:00:00Z',
          sizeBytes: 1048576,
          fileCount: 5,
          location: 'snapshots/provider-snap-1',
          expiresAt: '2026-04-30T00:00:00Z',
          legalHold: false,
          legalHoldReason: null,
          isImmutable: true,
          immutableUntil: '2026-04-30T00:00:00Z',
          immutabilityEnforcement: 'application',
          requestedImmutabilityEnforcement: 'provider',
          immutabilityFallbackReason: 'Bucket object lock no longer enabled',
        },
      ],
    }));

    render(<SnapshotBrowser />);

    expect(await screen.findByText(/Provider immutability was requested by policy/i)).toBeTruthy();
    expect(screen.getByText(/Bucket object lock no longer enabled/i)).toBeTruthy();
  });

  it('names the device in the snapshot picker and the details card', async () => {
    const base = {
      createdAt: '2026-03-31T00:00:00Z',
      sizeBytes: 1048576,
      fileCount: 5,
      location: null,
      expiresAt: null,
      legalHold: false,
      legalHoldReason: null,
      isImmutable: false,
      immutableUntil: null,
      immutabilityEnforcement: null,
      requestedImmutabilityEnforcement: null,
      immutabilityFallbackReason: null,
    };
    fetchMock.mockImplementationOnce(async () => makeJsonResponse({
      data: [
        { ...base, id: 'snap-1', label: 'Nightly', deviceId: 'd-1', deviceName: 'Mac Mini' },
        { ...base, id: 'snap-2', label: 'Whole machine', backupType: 'system_image', deviceId: 'd-2', deviceName: 'SRV01' },
      ],
    }));

    render(<SnapshotBrowser />);

    expect(await screen.findByRole('option', { name: 'Mac Mini (1 snapshot)' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Device'), { target: { value: 'd-2' } });
    expect(await screen.findByRole('option', { name: /^Whole machine — .+ — System image$/ })).toBeTruthy();
    expect((await screen.findByTestId('snapshot-device-name')).textContent).toBe('SRV01');
  });

  it('labels the storage location in the details card', async () => {
    render(<SnapshotBrowser />);

    await screen.findByText(/Snapshot Details/i);
    const location = screen.getByTestId('snapshot-location');
    expect(location.textContent).toContain('Location:');
    expect(location.textContent).toContain('snapshots/provider-snap-1');
  });

  it('says the file index is unavailable (not "still processing") when the API reports manifestUnavailable', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/snapshots/snap-1/browse') {
        return makeJsonResponse({ snapshotId: 'snap-1', manifestUnavailable: true, data: [] });
      }
      return base(input, init);
    });

    render(<SnapshotBrowser />);

    expect(await screen.findByText(/file list isn't available right now/i)).toBeTruthy();
    expect(screen.queryByText(/may still be processing/i)).toBeNull();
  });

  describe('the address', () => {
    const two = (input: unknown) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [
        { id: 'snap-1', jobId: 'job-1', deviceId: 'dev-2', deviceName: 'SRV-2', label: 'Newest', createdAt: '2026-03-31T00:00:00Z' },
        { id: 'snap-2', jobId: 'job-2', deviceId: 'dev-2', deviceName: 'SRV-2', label: 'Older', createdAt: '2026-03-30T00:00:00Z' },
      ] });
      if (url.includes('dir=%2FDocs')) return makeJsonResponse({ data: [{ name: 'plan.txt', path: '/Docs/plan.txt', type: 'file' }], nextCursor: null });
      if (url.includes('/search')) return makeJsonResponse({ data: [{ name: 'found.txt', path: '/Docs/found.txt', type: 'file' }], nextCursor: null });
      return makeJsonResponse({ data: [{ name: 'Docs', path: '/Docs', type: 'directory' }], nextCursor: null });
    };
    beforeEach(() => { fetchMock.mockImplementation(async (input) => two(input)); });
    afterEach(() => { window.location.hash = ''; });
    const picker = () => screen.findByLabelText('Snapshot') as Promise<HTMLSelectElement>;

    it.each(['snap-2', 'job-2'])('opens the snapshot that the link names (%s), not the newest', async (id) => {
      window.location.hash = `#snapshots&snapshot=${id}`;
      render(<SnapshotBrowser />);
      await waitFor(async () => expect(await picker()).toHaveValue('snap-2'));
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('snap-1/browse'))).toBe(false);
      expect(screen.getByRole('link', { name: 'SRV-2' })).toHaveAttribute('href', '/devices/dev-2');
    });

    it('keeps the chosen snapshot, its folder and the search for a reload', async () => {
      window.location.hash = '#snapshots';
      const { unmount } = render(<SnapshotBrowser />);
      fireEvent.change(await picker(), { target: { value: 'snap-2' } });
      fireEvent.click(await screen.findByRole('button', { name: 'Docs' }));
      expect(await screen.findByText('plan.txt')).toBeInTheDocument();
      expect(window.location.hash).toBe('#snapshots&snapshot=snap-2&folder=%2FDocs');
      unmount();

      const again = render(<SnapshotBrowser />);
      expect(await screen.findByText('plan.txt')).toBeInTheDocument();
      expect(await picker()).toHaveValue('snap-2');
      fireEvent.change(screen.getByTestId('snapshot-search-input'), { target: { value: 'found' } });
      expect(await screen.findByText('found.txt')).toBeInTheDocument();
      expect(window.location.hash).toContain('q=found');
      again.unmount();

      render(<SnapshotBrowser />);
      expect(await screen.findByText('found.txt')).toBeInTheDocument();
    });

    it('names the newest snapshot too once a folder of it is open', async () => {
      window.location.hash = '#snapshots';
      render(<SnapshotBrowser />);
      fireEvent.click(await screen.findByRole('button', { name: 'Docs' }));
      expect(await screen.findByText('plan.txt')).toBeInTheDocument();
      expect(window.location.hash).toBe('#snapshots&snapshot=snap-1&folder=%2FDocs');
    });

    it('reads every folder on the way again after one Retry', async () => {
      let broken = true;
      fetchMock.mockImplementation(async (input) => (broken && String(input).includes('/browse') ? makeJsonResponse({}, false, 500) : two(input)));
      window.location.hash = '#snapshots&snapshot=snap-2&folder=%2FDocs';
      render(<SnapshotBrowser />);
      await screen.findByTestId('snapshot-files-error');
      broken = false;
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('plan.txt')).toBeInTheDocument();
      expect((await screen.findAllByRole('button', { name: /Docs/ })).length).toBeGreaterThan(0);
      expect(screen.queryByText('No file tree available.')).toBeNull();
    });

    it('shows the device as text to a person who may not open devices', async () => {
      useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: 'backup', action: 'read' }] } as never });
      window.location.hash = '#snapshots&snapshot=snap-2';
      render(<SnapshotBrowser />);
      await waitFor(async () => expect(await picker()).toHaveValue('snap-2'));
      expect(screen.queryByRole('link', { name: 'SRV-2' })).toBeNull();
    });

    it('says so when the snapshot of the link is not there, and opens the newest', async () => {
      window.location.hash = '#snapshots&snapshot=gone&folder=%2FDocs';
      render(<SnapshotBrowser />);
      expect(await screen.findByTestId('snapshot-link-not-found')).toHaveTextContent('was not found');
      expect(await picker()).toHaveValue('snap-1');
      expect(window.location.hash).toBe('#snapshots');
    });
  });

  describe('with the snapshots of several devices (S20)', () => {
    const LIST = [
      { id: 'b-new', deviceId: 'dev-b', deviceName: 'SRV-B', label: 'B newest', createdAt: '2026-03-31T00:00:00Z' },
      { id: 'a-new', jobId: 'job-a', deviceId: 'dev-a', deviceName: 'SRV-A', label: 'A newest', createdAt: '2026-03-30T00:00:00Z' },
      { id: 'a-old', deviceId: 'dev-a', deviceName: 'SRV-A', label: 'A older', createdAt: '2026-03-29T00:00:00Z' },
    ];
    let list: object[];
    let refused: string;
    beforeEach(() => {
      list = LIST;
      refused = '';
      window.location.hash = '#snapshots';
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/snapshots') return makeJsonResponse({ data: list });
        if (refused && url.startsWith(`/backup/snapshots/${refused}/`)) return makeJsonResponse({ code: 'private_checkpoint' }, false, 409);
        return makeJsonResponse({ data: [{ name: 'Docs', path: '/Docs', type: 'directory' }], nextCursor: null });
      });
    });
    afterEach(() => { window.location.hash = ''; });
    const device = () => screen.findByLabelText('Device') as Promise<HTMLSelectElement>;
    const snapshot = () => screen.queryByLabelText('Snapshot') as HTMLSelectElement | null;
    const opened = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/browse'));
    const choose = async (key: string) => fireEvent.change(await device(), { target: { value: key } });

    it('asks for the device first and opens nothing by itself', async () => {
      render(<SnapshotBrowser />);
      expect(await device()).toHaveValue('');
      expect([...(await device()).options].map((option) => option.textContent)).toEqual(['Select a device', 'SRV-A (2 snapshots)', 'SRV-B (1 snapshot)']);
      expect(screen.getByTestId('snapshot-device-required')).toHaveTextContent('Choose the device whose snapshots you want to browse.');
      expect(snapshot()).toBeNull();
      expect(screen.queryByTestId('snapshot-columns')).toBeNull();
      expect(screen.queryByTestId('snapshot-browser-restore-link')).toBeNull();
      expect(opened()).toEqual([]);
      expect(window.location.hash).toBe('#snapshots');
    });

    it('then shows only the snapshots of that device, with its newest open', async () => {
      render(<SnapshotBrowser />);
      await choose('dev-a');
      await waitFor(() => expect(snapshot()).toHaveValue('a-new'));
      expect([...snapshot()!.options].map((option) => option.value)).toEqual(['a-new', 'a-old']);
      expect(window.location.hash).toBe('#snapshots&snapshot=a-new');
      expect(await screen.findAllByRole('button', { name: /Docs/ })).not.toHaveLength(0);
      expect(opened().every((url) => url.includes('/a-new/'))).toBe(true);

      await choose('dev-b');
      await waitFor(() => expect(snapshot()).toHaveValue('b-new'));
      expect([...snapshot()!.options].map((option) => option.value)).toEqual(['b-new']);
    });

    it.each(['a-old', 'job-a'])('opens the snapshot of an address (%s) directly, with its device', async (id) => {
      window.location.hash = `#snapshots&snapshot=${id}`;
      render(<SnapshotBrowser />);
      await waitFor(() => expect(snapshot()).toHaveValue(id === 'job-a' ? 'a-new' : id));
      expect(await device()).toHaveValue('dev-a');
      expect(opened().some((url) => url.includes('/b-new/'))).toBe(false);
    });

    it('asks for the device when the snapshot of the address is not there', async () => {
      window.location.hash = '#snapshots&snapshot=gone';
      render(<SnapshotBrowser />);
      expect(await screen.findByTestId('snapshot-link-not-found')).toBeInTheDocument();
      expect(await device()).toHaveValue('');
      expect(opened()).toEqual([]);
    });

    it('goes back to the device step with the plain address of the tab', async () => {
      window.location.hash = '#snapshots&snapshot=a-old';
      render(<SnapshotBrowser />);
      await waitFor(() => expect(snapshot()).toHaveValue('a-old'));
      act(() => { window.location.hash = '#snapshots'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
      await waitFor(() => expect(snapshot()).toBeNull());
      expect(await device()).toHaveValue('');
    });

    it('keeps the device when a snapshot of it is refused, and asks for another one', async () => {
      refused = 'a-new';
      render(<SnapshotBrowser />);
      await choose('dev-a');
      expect(await screen.findByText(/Choose a complete backup/)).toBeVisible();
      expect(await device()).toHaveValue('dev-a');
      expect(snapshot()).toHaveValue('');
      expect([...snapshot()!.options].map((option) => option.value)).toEqual(['', 'a-old']);
      fireEvent.change(snapshot()!, { target: { value: 'a-old' } });
      await waitFor(() => expect(snapshot()).toHaveValue('a-old'));
      expect(screen.queryByText(/Choose a complete backup/)).toBeNull();
    });

    it('asks for the device again when its only snapshot is refused', async () => {
      refused = 'b-new';
      render(<SnapshotBrowser />);
      await choose('dev-b');
      expect(await screen.findByText(/Choose a complete backup/)).toBeVisible();
      await waitFor(() => expect(screen.getByLabelText('Device')).toHaveValue(''));
      await choose('dev-a');
      await waitFor(() => expect(snapshot()).toHaveValue('a-new'));
      expect(screen.queryByText(/Choose a complete backup/)).toBeNull();
    });

    it('drops what was said of a refused snapshot when the address opens another one', async () => {
      refused = 'b-new';
      window.location.hash = '#snapshots&snapshot=b-new';
      render(<SnapshotBrowser />);
      expect(await screen.findByText(/Choose a complete backup/)).toBeVisible();
      act(() => { window.location.hash = '#snapshots&snapshot=a-old'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
      await waitFor(() => expect(snapshot()).toHaveValue('a-old'));
      expect(screen.queryByText(/Choose a complete backup/)).toBeNull();
    });

    describe('after Refresh', () => {
      const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

      it('opens the newest that is left of the one device', async () => {
        list = LIST.slice(1);
        render(<SnapshotBrowser />);
        await waitFor(() => expect(snapshot()).toHaveValue('a-new'));
        list = LIST.slice(2);
        refresh();
        await waitFor(() => expect(snapshot()).toHaveValue('a-old'));
        await waitFor(() => expect(opened().some((url) => url.includes('/a-old/'))).toBe(true));
      });

      it('asks for the device when the open snapshot is gone and several devices are left', async () => {
        render(<SnapshotBrowser />);
        await choose('dev-a');
        await waitFor(() => expect(snapshot()).toHaveValue('a-new'));
        list = [LIST[0]!, LIST[2]!];
        refresh();
        await waitFor(() => expect(snapshot()).toBeNull());
        expect(await device()).toHaveValue('');
        expect(opened().some((url) => url.includes('/b-new/'))).toBe(false);
      });

      it('keeps the open snapshot when a second device appears', async () => {
        list = LIST.slice(1);
        render(<SnapshotBrowser />);
        await waitFor(() => expect(snapshot()).toHaveValue('a-new'));
        list = LIST;
        refresh();
        await waitFor(async () => expect((await device()).options).toHaveLength(3));
        expect(snapshot()).toHaveValue('a-new');
        expect(await device()).toHaveValue('dev-a');
      });
    });

    it('needs no step when all snapshots are of one device', async () => {
      list = LIST.slice(1);
      render(<SnapshotBrowser />);
      await waitFor(() => expect(snapshot()).toHaveValue('a-new'));
      expect(await device()).toHaveValue('dev-a');
    });
  });

  it('says what went wrong in the words of the page, not in those of the code', async () => {
    fetchMock.mockImplementation(async () => makeJsonResponse({}, false, 500));
    render(<SnapshotBrowser />);
    expect(await screen.findByText('The snapshots could not be loaded.')).toBeInTheDocument();
  });

  describe('#11026 file list states', () => {
    const withBrowse = (browse: (url: string) => unknown) => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.startsWith('/backup/snapshots/snap-1/browse') || url.endsWith('/file-index/rebuild')) {
          const body = browse(url);
          return body instanceof Response ? body : makeJsonResponse(body);
        }
        return base(input, init);
      });
    };
    const browseCalls = () => fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/browse'));

    afterEach(() => {
      vi.useRealTimers();
    });

    it('shows building, polls, and on ready discards the cached empty answer and lists the folders', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let ready = false;
      withBrowse(() => (ready
        ? { index: { state: 'ready' }, data: [{ name: 'C:', path: '/C:', type: 'directory', fileCount: 3 }], nextCursor: null }
        : { index: { state: 'building' }, manifestUnavailable: true, data: [], nextCursor: null }));

      render(<SnapshotBrowser />);
      expect((await screen.findByTestId('snapshot-index-building')).textContent).toMatch(/Preparing this snapshot's file list/);
      expect(screen.queryByText(/may still be processing/i)).toBeNull();
      expect(screen.queryByText(/isn't available/i)).toBeNull();

      ready = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

      await waitFor(() => expect(screen.queryByTestId('snapshot-index-building')).toBeNull());
      expect((await screen.findAllByText('C:')).length).toBeGreaterThan(0);
      const calls = browseCalls();
      expect(calls).toContain('/backup/snapshots/snap-1/browse?limit=1');
      expect(calls.filter((u) => u === '/backup/snapshots/snap-1/browse').length).toBe(2);
    });

    it('an integrity failure says so and offers no retry', async () => {
      withBrowse(() => ({ index: { state: 'unavailable', failure: 'attestation_failed', retryable: false, deviceLocal: false }, data: [] }));
      render(<SnapshotBrowser />);
      expect((await screen.findByTestId('snapshot-index-unavailable')).textContent).toMatch(/failed its integrity check/);
      expect(screen.queryByTestId('snapshot-index-retry')).toBeNull();
    });

    it('a device-local snapshot says the list cannot be read from there, with no retry', async () => {
      withBrowse(() => ({ index: { state: 'unavailable', failure: 'manifest_missing', retryable: true, deviceLocal: true }, data: [] }));
      render(<SnapshotBrowser />);
      expect((await screen.findByTestId('snapshot-index-unavailable')).textContent).toMatch(/stored on the device/);
      expect(screen.queryByTestId('snapshot-index-retry')).toBeNull();
    });

    it('a retryable failure offers a retry that posts the rebuild and shows building', async () => {
      withBrowse((url) => (url.endsWith('/file-index/rebuild')
        ? makeJsonResponse({ index: { state: 'building' } }, true, 202)
        : { index: { state: 'unavailable', failure: 'provider_error', retryable: true, deviceLocal: false }, data: [] }));
      render(<SnapshotBrowser />);
      expect((await screen.findByTestId('snapshot-index-unavailable')).textContent).toMatch(/You can still restore the whole snapshot/);

      fireEvent.click(screen.getByTestId('snapshot-index-retry'));

      expect(await screen.findByTestId('snapshot-index-building')).toBeTruthy();
      expect(fetchMock).toHaveBeenCalledWith('/backup/snapshots/snap-1/file-index/rebuild', { method: 'POST' });
    });

    it('a truly empty snapshot shows the existing empty message', async () => {
      withBrowse(() => ({ index: { state: 'ready' }, data: [], nextCursor: null }));
      render(<SnapshotBrowser />);
      expect(await screen.findByText(/may still be processing/i)).toBeTruthy();
      expect(screen.queryByTestId('snapshot-index-building')).toBeNull();
      expect(screen.queryByTestId('snapshot-index-unavailable')).toBeNull();
    });
  });

  it('says there are no snapshots yet (not "still processing") when no snapshot exists', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/snapshots') return makeJsonResponse({ data: [] });
      return base(input, init);
    });
    render(<SnapshotBrowser />);
    expect(await screen.findByText(/no snapshots yet/i)).toBeTruthy();
    expect(screen.queryByText(/may still be processing/i)).toBeNull();
  });

  describe('#11026 file search', () => {
    const searchUrls = () => fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/search'));
    const withSearch = (search: (url: string) => unknown | Promise<unknown>, browse?: (url: string) => unknown) => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes('/snap-1/search')) {
          const out = await search(url);
          return out instanceof Object && 'json' in (out as object) ? (out as Response) : makeJsonResponse(out);
        }
        if (browse && url.startsWith('/backup/snapshots/snap-1/browse')) {
          const out = await browse(url);
          if (out) return out as Response;
        }
        return base(input, init);
      });
    };
    const hit = (name: string, path: string) => ({ name, path, type: 'file', sizeBytes: 5, modifiedAt: '2026-10-21T01:12:44.000Z' });
    const type = async (value: string) => {
      const input = await screen.findByTestId('snapshot-search-input');
      fireEvent.change(input, { target: { value } });
    };

    it('clears a refused search without browsing a different restore point', async () => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => input === '/backup/snapshots'
        ? makeJsonResponse({data: [{id: 'snap-1', label: 'Earlier'}, {id: 'snap-2', label: 'Other'}]})
        : base(input, init));
      withSearch(() => makeJsonResponse({code: 'private_checkpoint'}, false, 409));
      render(<SnapshotBrowser />);
      await type('report');
      expect(await screen.findByText(/Choose a complete backup/)).toBeVisible();
      expect(screen.queryByRole('option', {name: /Earlier/})).toBeNull();
      expect(screen.getByTestId('snapshot-search-input')).toHaveValue('');
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/snap-2/'))).toBe(false);
    });

    it('queries after the debounce and renders results with a one-file restore link', async () => {
      withSearch(() => ({ data: [hit('q3.xlsx', 'C:/finance/q3.xlsx')], nextCursor: null, index: { state: 'ready' } }));
      render(<SnapshotBrowser />);
      await type('q3');
      expect(searchUrls()).toEqual([]);
      const results = await screen.findByTestId('snapshot-search-results');
      expect(results.textContent).toContain('q3.xlsx');
      expect(results.textContent).toContain('C:/finance/q3.xlsx');
      expect(searchUrls()).toEqual(['/backup/snapshots/snap-1/search?q=q3']);
      const link = screen.getByTestId('snapshot-search-restore-link');
      expect(link.getAttribute('href')).toBe(`#restore?snapshot=snap-1&paths=${encodeURIComponent('C:/finance/q3.xlsx')}`);
    });

    it('shows a folder result, such as an empty folder (#11235), as a folder', async () => {
      withSearch(() => ({
        data: [{ name: 'Empty', path: '/C:/Data/Empty', type: 'directory' }, hit('empty.txt', 'C:/Data/empty.txt')],
        nextCursor: null,
        index: { state: 'ready' },
      }));
      render(<SnapshotBrowser />);
      await type('empty');
      await screen.findByTestId('snapshot-search-results');
      expect(screen.getAllByTestId('snapshot-search-hit-folder')).toHaveLength(1);
      expect(screen.getAllByTestId('snapshot-search-hit-file')).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Restore this folder' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Restore this file' }).getAttribute('href')).toBe(`#restore?snapshot=snap-1&paths=${encodeURIComponent('C:/Data/empty.txt')}`);
    });

    describe('a folder in the result', () => {
      const FOLDER = { name: 'Finance', path: '/C:/Data/Finance', type: 'directory' };
      const parent = (url: string) => new URL(url, 'http://x').searchParams;
      const open = async (browse: (url: string) => unknown) => {
        withSearch(() => ({ data: [FOLDER, hit('fin.txt', 'C:/Data/fin.txt')], nextCursor: null, index: { state: 'ready' } }), (url) => (parent(url).get('dir') === '/C:/Data' ? browse(url) : undefined));
        render(<SnapshotBrowser />);
        await type('fin');
        await screen.findByTestId('snapshot-search-results');
      };
      const holding = (fileCount: number) => () => makeJsonResponse({ data: [{ ...FOLDER, fileCount }], nextCursor: null });
      const box = () => screen.getByLabelText('Select Finance') as HTMLInputElement;
      const dialog = () => screen.findByTestId('snapshot-large-folder-dialog');
      const confirm = () => fireEvent.click(screen.getByTestId('snapshot-large-folder-confirm'));
      const restore = () => fireEvent.click(screen.getByRole('button', { name: 'Restore this folder' }));
      const target = `#restore?snapshot=snap-1&paths=${encodeURIComponent('/C:/Data/Finance')}`;
      beforeEach(() => { window.location.hash = ''; });

      it('is ticked only after the question when it holds more than 1,000 files', async () => {
        await open(holding(2500));
        fireEvent.click(box());
        expect(await dialog()).toHaveTextContent('Select the folder Finance?');
        expect(await dialog()).toHaveTextContent('about 2,500 files');
        expect(box().checked).toBe(false);
        confirm();
        expect(box().checked).toBe(true);
      });

      it('is restored only after the question when it holds more than 1,000 files', async () => {
        await open(holding(2500));
        restore();
        expect(await dialog()).toHaveTextContent('Restore the folder Finance?');
        expect(await dialog()).toHaveTextContent('about 2,500 files');
        expect(window.location.hash).toBe('#snapshot=snap-1&q=fin');
        confirm();
        expect(window.location.hash).toBe(target);
      });

      it('is ticked and restored without a question when it holds few', async () => {
        await open(holding(3));
        fireEvent.click(box());
        await waitFor(() => expect(box().checked).toBe(true));
        restore();
        await waitFor(() => expect(window.location.hash).toBe(target));
        expect(screen.queryByTestId('snapshot-large-folder-dialog')).toBeNull();
      });

      it('is looked for on the later pages of its parent folder', async () => {
        await open((url) => (parent(url).get('cursor') === 'c2'
          ? holding(2500)()
          : makeJsonResponse({ data: [{ name: 'Archive', path: '/C:/Data/Archive', type: 'directory', fileCount: 1 }], nextCursor: 'c2' })));
        fireEvent.click(box());
        expect(await dialog()).toHaveTextContent('about 2,500 files');
      });

      it('asks also when the number of files cannot be read, and says so', async () => {
        await open(() => makeJsonResponse({}, false, 500));
        fireEvent.click(box());
        expect(await dialog()).toHaveTextContent('could not be read');
        expect(box().checked).toBe(false);
      });

      it('is neither ticked nor restored by a count that comes after another search', async () => {
        let give!: (response: Response) => void;
        await open(() => new Promise((resolve) => { give = resolve; }));
        restore();
        await waitFor(() => expect(give).toBeTruthy());
        await type('other');
        await waitFor(() => expect(searchUrls()).toHaveLength(2));
        await act(async () => { give(holding(3)()); await new Promise((r) => setTimeout(r, 0)); });
        expect(window.location.hash).toBe('#snapshot=snap-1&q=other');
        expect(screen.queryByTestId('snapshot-large-folder-dialog')).toBeNull();
      });
    });

    it('sends the input as typed (untrimmed) and does not query for a single character', async () => {
      withSearch(() => ({ data: [], nextCursor: null, index: { state: 'ready' } }));
      render(<SnapshotBrowser />);
      await type('a');
      await new Promise((r) => setTimeout(r, 450));
      expect(searchUrls()).toEqual([]);
      expect(screen.getByText('Type at least 2 characters')).toBeTruthy();
      await type(' ab ');
      await waitFor(() => expect(searchUrls()).toEqual(['/backup/snapshots/snap-1/search?q=%20ab%20']));
    });

    it('returns to the tree when the query is cleared', async () => {
      withSearch(() => ({ data: [hit('q3.xlsx', 'C:/q3.xlsx')], nextCursor: null, index: { state: 'ready' } }));
      render(<SnapshotBrowser />);
      await type('q3');
      await screen.findByTestId('snapshot-search-results');
      await type('');
      await waitFor(() => expect(screen.queryByTestId('snapshot-search-results')).toBeNull());
      expect(screen.getByTestId('snapshot-browser-restore-link')).toBeTruthy();
    });

    it('load more appends the next page using the cursor', async () => {
      withSearch((url) => (url.includes('cursor=')
        ? { data: [hit('b.txt', 'C:/b.txt')], nextCursor: null, index: { state: 'ready' } }
        : { data: [hit('a.txt', 'C:/a.txt')], nextCursor: 'cur 1', index: { state: 'ready' } }));
      render(<SnapshotBrowser />);
      await type('txt');
      fireEvent.click(await screen.findByTestId('snapshot-search-more'));
      await waitFor(() => expect(screen.getAllByTestId('snapshot-search-restore-link')).toHaveLength(2));
      expect(searchUrls()[1]).toBe('/backup/snapshots/snap-1/search?q=txt&cursor=cur%201');
      expect(screen.queryByTestId('snapshot-search-more')).toBeNull();
    });

    it('says no files match when the index is ready and nothing matched', async () => {
      withSearch(() => ({ data: [], nextCursor: null, index: { state: 'ready' } }));
      render(<SnapshotBrowser />);
      await type('zz');
      expect((await screen.findByTestId('snapshot-search-empty')).textContent).toBe('No files match');
    });

    it('shows a retryable timeout message when the search query times out', async () => {
      let calls = 0;
      withSearch(() => {
        calls += 1;
        return calls === 1
          ? makeJsonResponse({ code: 'index_query_timeout' }, false, 503)
          : { data: [hit('a.txt', 'C:/a.txt')], nextCursor: null, index: { state: 'ready' } };
      });
      render(<SnapshotBrowser />);
      await type('zz');
      expect((await screen.findByTestId('snapshot-search-timeout')).textContent).toContain('Searching took too long. Try again.');
      expect(screen.queryByTestId('snapshot-search-empty')).toBeNull();
      fireEvent.click(screen.getByTestId('snapshot-search-timeout-retry'));
      expect(await screen.findByTestId('snapshot-search-results')).toBeTruthy();
    });

    it('shows the tree timeout message, not a generic failure or empty folder, when browse times out', async () => {
      withSearch(() => ({}), () => makeJsonResponse({ code: 'index_query_timeout' }, false, 503));
      render(<SnapshotBrowser />);
      const notice = await screen.findByTestId('snapshot-browse-timeout');
      expect(notice.textContent).toContain('Listing this folder took too long. Try again.');
      expect(screen.queryByText('Failed to browse snapshot')).toBeNull();
      expect(screen.queryByText(/may still be processing/i)).toBeNull();
    });

    it('a stale response for an older query does not replace a newer one', async () => {
      let releaseOld!: () => void;
      const oldGate = new Promise<void>((r) => { releaseOld = r; });
      withSearch(async (url) => {
        if (url.endsWith('q=ab')) {
          await oldGate;
          return { data: [hit('old.txt', 'C:/old.txt')], nextCursor: null, index: { state: 'ready' } };
        }
        return { data: [hit('new.txt', 'C:/new.txt')], nextCursor: null, index: { state: 'ready' } };
      });
      render(<SnapshotBrowser />);
      await type('ab');
      await waitFor(() => expect(searchUrls()).toHaveLength(1));
      await type('abc');
      await screen.findByText('new.txt');
      await act(async () => { releaseOld(); await Promise.resolve(); });
      expect(screen.getByText('new.txt')).toBeTruthy();
      expect(screen.queryByText('old.txt')).toBeNull();
    });

    it('shows the index state instead of "No files match" while the index is building', async () => {
      withSearch(() => ({ data: [], nextCursor: null, index: { state: 'building' } }));
      render(<SnapshotBrowser />);
      await type('zz');
      expect((await screen.findAllByTestId('snapshot-index-building')).length).toBeGreaterThan(0);
      expect(screen.queryByTestId('snapshot-search-empty')).toBeNull();
    });
  });

  it('gives the snapshot picker and the immutability select accessible names', async () => {
    render(<SnapshotBrowser />);

    await screen.findByText(/Protection Controls/i);
    expect(screen.getByRole('combobox', { name: 'Snapshot' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Immutability enforcement' })).toBeTruthy();
  });

  it('badges a system_image snapshot with its backup type', async () => {
    fetchMock.mockImplementationOnce(async () => makeJsonResponse({
      data: [
        {
          id: 'snap-1',
          label: 'Nightly Snapshot',
          createdAt: '2026-03-31T00:00:00Z',
          backupType: 'system_image',
          sizeBytes: 1048576,
          fileCount: 13,
          location: 'snapshots/provider-snap-1',
          expiresAt: '2026-04-30T00:00:00Z',
          legalHold: false,
          legalHoldReason: null,
          isImmutable: false,
          immutableUntil: null,
          immutabilityEnforcement: null,
          requestedImmutabilityEnforcement: null,
          immutabilityFallbackReason: null,
        },
      ],
    }));

    render(<SnapshotBrowser />);

    expect(await screen.findByText(/System image/i)).toBeTruthy();
  });

  it('shows the bare-metal verdict badge with reasons for a not-restorable snapshot', async () => {
    fetchMock.mockImplementationOnce(async () => makeJsonResponse({
      data: [
        {
          id: 'snap-1',
          label: 'Whole machine',
          createdAt: '2026-04-01T00:00:00Z',
          backupType: 'system_image',
          sizeBytes: 5000000000,
          fileCount: 120000,
          location: 'snapshots/provider-snap-1',
          expiresAt: null,
          legalHold: false,
          legalHoldReason: null,
          isImmutable: false,
          immutableUntil: null,
          immutabilityEnforcement: null,
          requestedImmutabilityEnforcement: null,
          immutabilityFallbackReason: null,
          bareMetalRestorable: false,
          bareMetalReasons: ['LVM volumes are not supported'],
        },
      ],
    }));

    render(<SnapshotBrowser />);

    const badge = await screen.findByTestId('snapshot-bare-metal-no');
    expect(badge).toHaveAttribute('title', 'LVM volumes are not supported');
    expect(screen.queryByTestId('snapshot-bare-metal-ok')).toBeNull();
  });

  it('shows the bare-metal restorable badge for a restorable snapshot', async () => {
    fetchMock.mockImplementationOnce(async () => makeJsonResponse({
      data: [
        {
          id: 'snap-1',
          label: 'Whole machine',
          createdAt: '2026-04-01T00:00:00Z',
          backupType: 'system_image',
          sizeBytes: 5000000000,
          fileCount: 120000,
          location: 'snapshots/provider-snap-1',
          expiresAt: null,
          legalHold: false,
          legalHoldReason: null,
          isImmutable: false,
          immutableUntil: null,
          immutabilityEnforcement: null,
          requestedImmutabilityEnforcement: null,
          immutabilityFallbackReason: null,
          bareMetalRestorable: true,
          bareMetalReasons: [],
        },
      ],
    }));

    render(<SnapshotBrowser />);

    expect(await screen.findByTestId('snapshot-bare-metal-ok')).toBeTruthy();
    expect(screen.queryByTestId('snapshot-bare-metal-no')).toBeNull();
  });
});
