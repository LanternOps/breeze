import { cleanup, act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ThirdPartyCatalog from './ThirdPartyCatalog';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { listRow, pressRowAction } from './adminPagesTestServer';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const reads = () => fetchMock.mock.calls.filter(([, init]) => !init?.method).map(([url]) => url);
/** A cell of the table: the phone cards hold the same ones. */
const cell = (id: string, part: string) => within(screen.getByTestId(`catalog-table-row-${id}`)).queryByTestId(`catalog-row-${id}-${part}`);

const makeJsonResponse = (payload: unknown, ok = true, status?: number): Response => {
  const finalStatus = status ?? (ok ? 200 : 500);
  return {
    ok,
    status: finalStatus,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
    clone: vi.fn().mockImplementation(function (this: Response) { return this; }),
  } as unknown as Response;
};

const sampleItems = [
  {
    id: '1',
    source: 'third_party',
    packageId: 'Mozilla.Firefox',
    vendor: 'Mozilla',
    friendlyName: 'Mozilla Firefox',
    category: 'application',
    defaultSeverity: 'important',
    breezeTested: true,
    lastTestedAt: '2026-05-13T12:00:00Z',
    lastTestedVersion: '121.0',
    lastTestedResult: 'pass',
    notes: null,
    homepageUrl: 'https://www.mozilla.org/firefox/',
  },
  {
    id: '2',
    source: 'third_party',
    packageId: 'Google.Chrome',
    vendor: 'Google',
    friendlyName: 'Google Chrome',
    category: 'application',
    defaultSeverity: 'important',
    breezeTested: false,
    lastTestedAt: null,
    lastTestedVersion: null,
    lastTestedResult: null,
    notes: null,
    homepageUrl: null,
  },
  {
    // Hostile homepageUrl — getSafeExternalHref must reject the javascript:
    // scheme so this can never become an <a href="javascript:...">. Regression
    // guard against reverting the wiring to href={entry.homepageUrl}.
    id: '3',
    source: 'third_party',
    packageId: 'Evil.Corp',
    vendor: 'Evil Corp',
    friendlyName: 'Evil Corp Suite',
    category: 'application',
    defaultSeverity: 'critical',
    breezeTested: false,
    lastTestedAt: null,
    lastTestedVersion: null,
    lastTestedResult: null,
    notes: null,
    homepageUrl: 'javascript:alert(1)',
  },
];

/** Opens the window that asks for the version. */
async function openTest(id: string, version?: string) {
  await pressRowAction('catalog', id, 'retest');
  if (version !== undefined) fireEvent.change(screen.getByLabelText('Version to test'), { target: { value: version } });
}

describe('ThirdPartyCatalog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
    window.history.replaceState(null, '', '/admin/third-party-catalog');
    fetchMock.mockResolvedValue(makeJsonResponse({ items: sampleItems, total: sampleItems.length }));
  });

  it('says the catalog only names and rates patches and is not the maintenance list (#12053)', async () => {
    render(<ThirdPartyCatalog />);
    const note = await screen.findByTestId('catalog-scope-note');
    expect(note).toHaveTextContent(/does not decide which apps are updated/i);
    expect(note).toHaveTextContent(/per-user winget installs/i);
  });

  it('a failed read is an error with Retry, not an empty catalog with 0 entries', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'Service unavailable' }, false, 503));
    render(<ThirdPartyCatalog />);
    expect(await screen.findByTestId('catalog-state-error')).toHaveTextContent('Service unavailable');
    expect(screen.queryByTestId('catalog-empty')).toBeNull();
    expect(screen.getByTestId('catalog-total')).not.toHaveTextContent('0');

    fireEvent.click(screen.getByTestId('catalog-state-retry'));
    expect(await listRow('catalog', '1')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-state-error')).toBeNull();
    expect(screen.getByTestId('catalog-total')).toHaveTextContent('3');
  });

  it('a failed read of another search does not show the rows of the search before', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.change(screen.getByTestId('catalog-search'), { target: { value: 'zoom' } });
    expect(await screen.findByTestId('catalog-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-table-row-1')).toBeNull();
    expect(screen.queryByTestId('catalog-empty')).toBeNull();
  });

  it('a failed Refresh keeps the rows and says that the read failed', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    fetchMock.mockResolvedValueOnce(makeJsonResponse({}, false, 500));
    fireEvent.click(screen.getByTestId('catalog-refresh'));
    expect(await screen.findByTestId('catalog-stale')).toBeInTheDocument();
    expect(screen.getByTestId('catalog-table-row-1')).toBeInTheDocument();
  });

  it('a Refresh that the server refuses leaves no old total, and Refresh is the way back', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'Bad request' }, false, 400));
    fireEvent.click(screen.getByTestId('catalog-refresh'));
    expect(await screen.findByTestId('catalog-state-error')).toHaveTextContent('Bad request');
    expect(screen.queryByTestId('catalog-table-row-1')).toBeNull();
    expect(screen.getByTestId('catalog-total')).not.toHaveTextContent(/\d/);
    fireEvent.click(screen.getByTestId('catalog-refresh'));
    expect(await listRow('catalog', '1')).toBeInTheDocument();
    expect(screen.getByTestId('catalog-total')).toHaveTextContent('3');
  });

  it('the test window starts with the version of the last test, or empty, and needs one', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    fetchMock.mockClear();
    await openTest('1');
    const field = screen.getByLabelText('Version to test');
    expect(field).toHaveValue('121.0');
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: '  ' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.click(screen.getByTestId('catalog-test-submit'));
    expect(screen.getByTestId('catalog-test-submit')).toHaveAttribute('aria-disabled', 'true');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a test that could not be started is told in the window with the version still there, and nowhere after it is closed', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'test already in progress' }, false, 409));
    await openTest('1', '122.0');
    fireEvent.click(screen.getByTestId('catalog-test-submit'));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('test already in progress');
    expect(screen.getByLabelText('Version to test')).toHaveValue('122.0');
    expect(cell('1', 'test-running')).toBeNull();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByText('test already in progress')).toBeNull());
  });

  it('a test that started closes the window, is said on the page and shown in its row', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    await openTest('1', '122.0');
    fireEvent.keyDown(screen.getByLabelText('Version to test'), { key: 'Enter' });
    expect(await screen.findByTestId('catalog-notice')).toHaveTextContent('Test queued for Mozilla Firefox');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(cell('1', 'test-running')).toBeInTheDocument();
  });

  it('a result that came while the window was open is not taken for the result of the new test', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    await openTest('1', '122.0');
    fetchMock.mockResolvedValue(makeJsonResponse({ items: [{ ...sampleItems[0], lastTestedAt: '2026-06-01T12:00:00Z', lastTestedResult: 'fail' }], total: 1 }));
    fireEvent.click(screen.getByTestId('catalog-refresh'));
    await waitFor(() => expect(cell('1', 'test-status')).toHaveTextContent('fail'));
    fireEvent.click(screen.getByTestId('catalog-test-submit'));
    expect(await screen.findByTestId('catalog-notice')).toHaveTextContent('Test queued for Mozilla Firefox');
    expect(cell('1', 'test-running')).toBeInTheDocument();
  });

  it('a read that takes longer than the poll of a running test still lands', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<ThirdPartyCatalog />);
      await listRow('catalog', '1');
      fetchMock.mockImplementation((_url, init) => (init as RequestInit | undefined)?.method === 'POST'
        ? Promise.resolve(makeJsonResponse({ testId: 'rt' }))
        : new Promise((resolve) => { setTimeout(() => resolve(makeJsonResponse({ items: [{ ...sampleItems[0], lastTestedAt: '2026-06-01T12:00:00Z', lastTestedResult: 'fail' }], total: 1 })), 7000); }));
      await openTest('1');
      fireEvent.click(screen.getByTestId('catalog-test-submit'));
      await screen.findByTestId('catalog-notice');
      const before = reads().length;
      await act(async () => { await vi.advanceTimersByTimeAsync(5500); });
      expect(reads().length).toBe(before + 1);
      // The entries stay on screen meanwhile.
      expect(cell('1', 'test-running')).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
      expect(cell('1', 'test-status')).toHaveTextContent('fail');
      expect(screen.getByTestId('catalog-notice')).toHaveTextContent('Mozilla Firefox: fail');
      expect(reads().length).toBe(before + 1);
    } finally {
        vi.useRealTimers();
    }
  });

  it('an answer without a list is a failed read', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({}));
    render(<ThirdPartyCatalog />);
    expect(await screen.findByTestId('catalog-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-empty')).toBeNull();
  });

  it('renders entries with vendor, package name, and winget id', async () => {
    render(<ThirdPartyCatalog />);
    const table = (await listRow('catalog', '1')).closest('table');
    expect(table).toHaveTextContent('Google Chrome');
    expect(table).toHaveTextContent('Mozilla.Firefox');
    expect(table).toHaveTextContent('Google.Chrome');
  });

  it('renders the friendlyName as a safe external link when homepageUrl passes the guard', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');

    const row = screen.getByTestId('catalog-table-row-1');
    const link = within(row).getByText('Mozilla Firefox').closest('a');
    expect(link).not.toBeNull();
    // href must be exactly the safe URL — not href={entry.homepageUrl} raw.
    expect(link).toHaveAttribute('href', 'https://www.mozilla.org/firefox/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer');
  });

  it('renders a hostile javascript: homepageUrl as plain text with no anchor (#xss guard)', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '3');

    const row = screen.getByTestId('catalog-table-row-3');
    // The friendlyName is present...
    expect(within(row).getByText('Evil Corp Suite')).toBeTruthy();
    // ...but it must NOT be wrapped in an anchor (guard rejected the scheme),
    // and there must be no href smuggling the javascript: payload through.
    expect(within(row).getByText('Evil Corp Suite').closest('a')).toBeNull();
    expect(within(row).queryByRole('link')).toBeNull();
    expect(row.querySelector('a')).toBeNull();
    expect(row.querySelector('[href]')).toBeNull();
  });

  it('renders the friendlyName as plain text when homepageUrl is null', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '2');

    const row = screen.getByTestId('catalog-table-row-2');
    expect(within(row).getByText('Google Chrome')).toBeTruthy();
    expect(within(row).getByText('Google Chrome').closest('a')).toBeNull();
    expect(within(row).queryByRole('link')).toBeNull();
  });

  it('shows breeze-tested badge only on tested entries', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    expect(cell('1', 'tested-badge')).toBeTruthy();
    expect(cell('2', 'tested-badge')).toBeNull();
  });

  it('shows total count', async () => {
    render(<ThirdPartyCatalog />);
    await waitFor(() => {
      expect(screen.getByTestId('catalog-total').textContent).toBe(String(sampleItems.length));
    });
  });

  it('the search and the filter stand in the address', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    expect(screen.getByRole('textbox', { name: /Search by name, vendor, or winget ID/ })).toBe(screen.getByTestId('catalog-search'));
    fireEvent.change(screen.getByTestId('catalog-search'), { target: { value: 'firefox' } });
    await waitFor(() => expect(window.location.hash).toContain('q=firefox'));
    fireEvent.click(screen.getByTestId('catalog-filter-tested'));
    await waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/third-party-catalog?limit=50&offset=0&search=firefox&breezeTested=true'));
    const address = window.location.hash;

    // The same address, opened anew, asks for the same entries at once and for no others.
    cleanup();
    fetchMock.mockClear();
    window.history.replaceState(null, '', `/admin/third-party-catalog${address}`);
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/third-party-catalog?limit=50&offset=0&search=firefox&breezeTested=true']);
    expect(screen.getByTestId('catalog-search')).toHaveValue('firefox');
    expect(screen.getByTestId('catalog-filter-tested')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a filter in the address that the list cannot be asked for loads nothing and can be cleared', async () => {
    window.history.replaceState(null, '', '/admin/third-party-catalog#filters=broken');
    render(<ThirdPartyCatalog />);
    await screen.findByTestId('catalog-state-unreadable');
    fireEvent.click(screen.getByTestId('catalog-add-button'));
    for (const field of ['packageId', 'vendor', 'friendlyName']) fireEvent.change(screen.getByTestId(`catalog-editor-${field}`), { target: { value: 'New' } });
    fireEvent.click(screen.getByTestId('catalog-editor-submit'));
    await waitFor(() => expect(screen.queryByTestId('catalog-editor-modal')).toBeNull());
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/third-party-catalog']);
    fetchMock.mockClear();
    fireEvent.click(screen.getByTestId('catalog-state-clear-filters'));
    await listRow('catalog', '1');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/third-party-catalog?limit=50&offset=0']);
  });

  it('every entry can be reached: the pages go to the server, and stay when a row changes', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ items: sampleItems, total: 731 }));
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    expect(screen.getByTestId('catalog-pager-range')).toHaveTextContent('731');
    expect(screen.getByTestId('catalog-total')).toHaveTextContent('731');
    fireEvent.click(screen.getByTestId('catalog-pager-next'));
    await waitFor(() => expect(reads().at(-1)).toBe('/third-party-catalog?limit=50&offset=50'));
    await listRow('catalog', '1');

    await pressRowAction('catalog', '1', 'edit');
    fireEvent.change(screen.getByTestId('catalog-editor-vendor'), { target: { value: 'Mozilla Inc.' } });
    const before = reads().length;
    fetchMock.mockResolvedValue(makeJsonResponse({ items: [{ ...sampleItems[0], vendor: 'Mozilla Inc.' }], total: 731 }));
    fireEvent.click(screen.getByTestId('catalog-editor-submit'));
    await waitFor(async () => expect(await listRow('catalog', '1')).toHaveTextContent('Mozilla Inc.'));
    expect(reads().slice(before)).toEqual(['/third-party-catalog?limit=50&offset=50']);
  });

  it('says why the list cannot be sorted, and offers no order of one page', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    for (const column of ['vendor', 'package', 'wingetId', 'severity', 'status', 'lastTest']) {
      expect(screen.getByTestId(`catalog-table-sort-disabled-${column}`)).toHaveAttribute('title', 'The catalog is always ordered by vendor, then by package.');
    }
  });

  it('the bare address of the sidebar and the command palette opens the first page of every entry', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    expect(reads()).toEqual(['/third-party-catalog?limit=50&offset=0']);
    expect(screen.getByTestId('catalog-search')).toHaveValue('');
  });

  it('a search that finds nothing is not an empty catalog', async () => {
    window.history.replaceState(null, '', '/admin/third-party-catalog#q=nothing');
    fetchMock.mockResolvedValue(makeJsonResponse({ items: [], total: 0 }));
    render(<ThirdPartyCatalog />);
    expect(await screen.findByTestId('catalog-state-no-match')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-empty')).toBeNull();
  });

  it('the result of a test is told also when its entry is no longer on the page on screen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<ThirdPartyCatalog />);
      await listRow('catalog', '1');
      fetchMock.mockImplementation(async (url, init) => {
        if (init?.method) return makeJsonResponse({ testId: 'rt' });
        if (String(url).includes('search=chrome')) return makeJsonResponse({ items: [sampleItems[1]], total: 1 });
        return makeJsonResponse({ items: [{ ...sampleItems[0], lastTestedAt: '2026-06-01T12:00:00Z', lastTestedResult: 'fail' }], total: 1 });
      });
      await openTest('1', '122.0');
      fireEvent.click(screen.getByTestId('catalog-test-submit'));
      expect(await screen.findByTestId('catalog-notice')).toHaveTextContent('Test queued for Mozilla Firefox');
      fireEvent.change(screen.getByTestId('catalog-search'), { target: { value: 'chrome' } });
      await waitFor(() => expect(screen.queryByTestId('catalog-table-row-1')).toBeNull());
      await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
      await waitFor(() => expect(screen.getByTestId('catalog-notice')).toHaveTextContent('Mozilla Firefox: fail'));
      expect(reads()).toContain('/third-party-catalog?limit=500&offset=0&search=Mozilla.Firefox');
      expect(screen.getByTestId('catalog-search')).toHaveValue('chrome');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refetches with search query when search input changes', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');

    fireEvent.change(screen.getByTestId('catalog-search'), { target: { value: 'firefox' } });

    await waitFor(() => {
      const last = fetchMock.mock.calls.at(-1)?.[0];
      expect(String(last)).toContain('search=firefox');
    });
  });

  it('refetches with breezeTested=true when filter checkbox toggled', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');

    fireEvent.click(screen.getByTestId('catalog-filter-tested'));

    await waitFor(() => {
      const last = fetchMock.mock.calls.at(-1)?.[0];
      expect(String(last)).toContain('breezeTested=true');
    });
  });

  it('shows empty state when no items returned', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ items: [], total: 0 }));
    render(<ThirdPartyCatalog />);
    await screen.findByTestId('catalog-empty');
  });

  it('shows error state on fetch failure', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({}, false));
    render(<ThirdPartyCatalog />);
    await screen.findByText(/Failed to load catalog/);
  });

  it('opens the editor when "Add package" is clicked', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');

    fireEvent.click(screen.getByTestId('catalog-add-button'));

    expect(screen.getByTestId('catalog-editor-modal')).toBeTruthy();
    expect(screen.getByText('Add catalog entry')).toBeTruthy();
  });

  it('opens the editor pre-filled when edit row clicked', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');

    await pressRowAction('catalog', '1', 'edit');

    expect(screen.getByTestId('catalog-editor-modal')).toBeTruthy();
    expect(screen.getByText('Edit catalog entry')).toBeTruthy();
    expect((screen.getByTestId('catalog-editor-packageId') as HTMLInputElement).value).toBe('Mozilla.Firefox');
    expect((screen.getByTestId('catalog-editor-vendor') as HTMLInputElement).value).toBe('Mozilla');
  });

  it('opens an entry with its stored ecosystem (#14905)', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ items: [{ ...sampleItems[0]!, osvEcosystem: 'npm' }], total: 1 }));
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    await pressRowAction('catalog', '1', 'edit');
    expect((screen.getByTestId('catalog-editor-ecosystem') as HTMLSelectElement).value).toBe('npm');
  });

  it('POSTs new entry when editor submitted', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (method === 'POST' && url === '/third-party-catalog') {
        return makeJsonResponse({ id: 'new', packageId: 'Foo.Bar', vendor: 'Foo', friendlyName: 'Foo Bar' });
      }
      return makeJsonResponse({ items: sampleItems, total: sampleItems.length });
    });

    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');

    fireEvent.click(screen.getByTestId('catalog-add-button'));
    fireEvent.change(screen.getByTestId('catalog-editor-packageId'), { target: { value: 'Foo.Bar' } });
    fireEvent.change(screen.getByTestId('catalog-editor-vendor'), { target: { value: 'Foo' } });
    fireEvent.change(screen.getByTestId('catalog-editor-friendlyName'), { target: { value: 'Foo Bar' } });
    fireEvent.click(screen.getByTestId('catalog-editor-submit'));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(([url, init]) =>
        String(url) === '/third-party-catalog' && (init as RequestInit | undefined)?.method === 'POST'
      );
      expect(postCall).toBeDefined();
      const body = JSON.parse(String((postCall![1] as RequestInit).body));
      expect(body.packageId).toBe('Foo.Bar');
      expect(body.vendor).toBe('Foo');
      expect(body.friendlyName).toBe('Foo Bar');
    });
  });

  it('PATCHes existing entry on edit submit', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (method === 'PATCH') {
        return makeJsonResponse({ id: '1', vendor: 'Mozilla Inc.' });
      }
      return makeJsonResponse({ items: sampleItems, total: sampleItems.length });
    });

    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');

    await pressRowAction('catalog', '1', 'edit');
    fireEvent.change(screen.getByTestId('catalog-editor-vendor'), { target: { value: 'Mozilla Inc.' } });
    fireEvent.click(screen.getByTestId('catalog-editor-submit'));

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(([url, init]) =>
        String(url) === '/third-party-catalog/1' && (init as RequestInit | undefined)?.method === 'PATCH'
      );
      expect(patchCall).toBeDefined();
    });
  });

  it('renders last_tested_result chip for breeze-tested entries', async () => {
    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');
    const chip = cell('1', 'test-status')!;
    expect(chip.textContent).toMatch(/pass/i);
  });

  it('POSTs to /test endpoint when re-test clicked', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (method === 'POST' && url === '/third-party-catalog/1/test') {
        return makeJsonResponse({ testId: 'rt-new', alreadyExisted: false });
      }
      return makeJsonResponse({ items: sampleItems, total: sampleItems.length });
    });

    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');

    await openTest('1');
    fireEvent.click(screen.getByTestId('catalog-test-submit'));

    await waitFor(() => {
      const testCall = fetchMock.mock.calls.find(([url, init]) =>
        String(url) === '/third-party-catalog/1/test' &&
        (init as RequestInit | undefined)?.method === 'POST'
      );
      expect(testCall).toBeDefined();
      const body = JSON.parse(String((testCall![1] as RequestInit).body));
      expect(body.version).toBe('121.0');
    });
  });

  it('DELETEs entry after confirmation', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (method === 'DELETE') {
        return makeJsonResponse({ deleted: true });
      }
      return makeJsonResponse({ items: sampleItems, total: sampleItems.length });
    });

    render(<ThirdPartyCatalog />);
    await listRow('catalog', '1');

    await pressRowAction('catalog', '1', 'delete');
    fireEvent.click(await screen.findByTestId('catalog-delete-confirm'));

    await waitFor(() => {
      const deleteCall = fetchMock.mock.calls.find(([url, init]) =>
        String(url) === '/third-party-catalog/1' && (init as RequestInit | undefined)?.method === 'DELETE'
      );
      expect(deleteCall).toBeDefined();
    });
  });

  it('renders a platform-admin permission state on any 403 (#721 Case 1)', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ error: 'platform admin access required' }, false, 403),
    );

    render(<ThirdPartyCatalog />);

    const state = await screen.findByTestId('catalog-requires-platform-admin');
    expect(state.textContent).toContain('Only platform administrators can open this page.');

    // Generic "Failed to load catalog" red banner must NOT appear in this state
    // — that's the whole point of the issue.
    expect(screen.queryByText(/Failed to load catalog/i)).toBeNull();
    // And we should NOT have rendered the data-testid="catalog-total" counter
    // at "0", which was the second tell from the QA walkthrough.
    expect(screen.queryByTestId('catalog-total')).toBeNull();
  });

  it('renders the permission state for a 403 regardless of body wording', async () => {
    // The endpoint is platform-admin-gated end-to-end, so any 403 is a
    // platform-admin denial. A backend rewording of the error string
    // (e.g. "platform_admin_required" or "forbidden") must NOT cause the
    // page to fall back to the generic "Failed to load" banner — that
    // would be a silent regression invisible to the previous body-sniff
    // test design. (Todd review on #857.)
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ error: 'forbidden' }, false, 403),
    );

    render(<ThirdPartyCatalog />);

    const state = await screen.findByTestId('catalog-requires-platform-admin');
    expect(state.textContent).toContain('Only platform administrators can open this page.');
    expect(screen.queryByText(/Failed to load catalog/i)).toBeNull();
  });

  it('surfaces a generic error banner for non-403 failures (500)', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({ error: 'internal' }, false, 500),
    );

    render(<ThirdPartyCatalog />);

    expect(await screen.findByTestId('catalog-state-error')).toHaveTextContent('internal');
    expect(screen.queryByTestId('catalog-requires-platform-admin')).toBeNull();
  });
});
