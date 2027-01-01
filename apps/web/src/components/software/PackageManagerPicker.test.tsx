import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import PackageManagerPicker, { type SelectedPackageMethod } from './PackageManagerPicker';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const CHROME = {
  platform: 'windows',
  kind: 'winget',
  packageId: 'Google.Chrome',
  name: 'Google Chrome',
  vendor: 'Google',
  latestVersion: '120.0',
  breezeTested: { version: '119.0', testedAt: '2026-08-01T00:00:00.000Z' },
};

const FIREFOX_CASK = {
  platform: 'macos',
  kind: 'homebrew_cask',
  packageId: 'firefox',
  name: 'Firefox',
  vendor: 'Mozilla',
};

/** Route mock keyed on the platform query param. */
function searchMock(byPlatform: { windows?: unknown; macos?: unknown }) {
  fetchMock.mockImplementation((url: string) => {
    if (!url.startsWith('/software/package-search')) {
      return Promise.resolve(jsonResponse({}, false, 404));
    }
    const platform = new URL(url, 'https://x').searchParams.get('platform');
    const payload =
      platform === 'macos'
        ? (byPlatform.macos ?? { results: [FIREFOX_CASK] })
        : (byPlatform.windows ?? { results: [CHROME] });
    return Promise.resolve(jsonResponse(payload));
  });
}

const typeQuery = (value: string) =>
  fireEvent.change(screen.getByLabelText('Search packages'), { target: { value } });

function renderPicker(methods: SelectedPackageMethod[] = []) {
  const onChange = vi.fn();
  const view = render(<PackageManagerPicker methods={methods} onChange={onChange} />);
  return { onChange, view };
}

describe('PackageManagerPicker platform choice', () => {
  it('is one named group of two radios with one tab stop, and the arrow keys choose', async () => {
    fetchMock.mockReset();
    const user = userEvent.setup();
    renderPicker();
    const group = screen.getByRole('radiogroup', { name: 'Package platform' });
    const [windows, macos] = within(group).getAllByRole('radio');
    expect(windows).toBeChecked();
    expect(screen.queryByRole('tablist')).toBeNull();

    await user.tab();
    expect(windows).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(macos).toBeChecked();
    expect(macos).toHaveFocus();
    expect(screen.getByRole('radio', { name: 'macOS', checked: true })).toBe(macos);
    await user.tab();
    expect(screen.getByLabelText('Search packages')).toHaveFocus();
  });
});

describe('PackageManagerPicker', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  describe('index freshness (#12052)', () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

    it('shows when the winget index was last updated, without a stale warning when recent', async () => {
      searchMock({ windows: { results: [CHROME], indexUpdatedAt: hoursAgo(5) } });
      renderPicker();
      typeQuery('chrome');

      const note = await screen.findByTestId('index-freshness');
      expect(note).toHaveTextContent(/Index last updated/);
      expect(note).toHaveTextContent(/5 hours ago/);
      expect(screen.queryByTestId('index-stale')).not.toBeInTheDocument();
    });

    it('flags a stale index once the daily sync has missed a run (> 48 h)', async () => {
      searchMock({ windows: { results: [CHROME], indexUpdatedAt: hoursAgo(72) } });
      renderPicker();
      typeQuery('chrome');

      expect(await screen.findByTestId('index-stale')).toHaveTextContent(/out of date/i);
    });

    it('shows freshness on a genuine zero-hit search too', async () => {
      searchMock({ windows: { results: [], indexUpdatedAt: hoursAgo(2) } });
      renderPicker();
      typeQuery('zzzz');

      expect(await screen.findByTestId('index-freshness')).toBeInTheDocument();
      expect(screen.getByText('No packages matched')).toBeInTheDocument();
    });

    it('drops the freshness note when a later search fails', async () => {
      searchMock({ windows: { results: [CHROME], indexUpdatedAt: hoursAgo(5) } });
      renderPicker();
      typeQuery('chrome');
      await screen.findByTestId('index-freshness');

      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({}, false, 500)));
      typeQuery('chromium');
      await screen.findByText(/Package search failed/);
      expect(screen.queryByTestId('index-freshness')).not.toBeInTheDocument();
    });

    it('shows nothing for macOS (Homebrew has no winget index)', async () => {
      searchMock({ macos: { results: [FIREFOX_CASK] } });
      renderPicker();
      fireEvent.click(screen.getByRole('radio', { name: 'macOS' }));
      typeQuery('firefox');

      await screen.findByText('firefox');
      expect(screen.queryByTestId('index-freshness')).not.toBeInTheDocument();
    });
  });

  it('does not search until at least 2 characters are typed', async () => {
    searchMock({});
    renderPicker();

    typeQuery('c');
    await new Promise((r) => setTimeout(r, 400));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('debounces the search to a single request for rapid keystrokes', async () => {
    searchMock({});
    renderPicker();

    typeQuery('ch');
    typeQuery('chr');
    typeQuery('chrome');

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('/software/package-search');
    expect(url).toContain('platform=windows');
    expect(url).toContain('q=chrome');

    // …and nothing further fires after the debounce window elapses.
    await new Promise((r) => setTimeout(r, 400));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('renders results with the Breeze-tested pill and adds a method chip on click', async () => {
    const { onChange } = renderPicker();
    searchMock({});

    typeQuery('chrome');
    expect(await screen.findByText('Google.Chrome')).toBeInTheDocument();
    expect(screen.getByText(/Breeze tested v119\.0/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Google Chrome/ }));

    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        platform: 'windows',
        kind: 'winget',
        packageId: 'Google.Chrome',
        name: 'Google Chrome',
        vendor: 'Google',
      }),
    ]);
  });

  it('replaces an existing selection for the same platform+kind (the API rejects duplicates)', async () => {
    const { onChange } = renderPicker([
      { platform: 'windows', kind: 'winget', packageId: 'Old.Package' },
    ]);
    searchMock({});

    typeQuery('chrome');
    fireEvent.click(await screen.findByRole('button', { name: /Google Chrome/ }));

    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({ packageId: 'Google.Chrome', kind: 'winget' }),
    ]);
  });

  it('searches the macOS index when the platform tab is switched', async () => {
    renderPicker();
    searchMock({});

    typeQuery('firefox');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('radio', { name: 'macOS' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(String(fetchMock.mock.calls[1]![0])).toContain('platform=macos');
    expect(await screen.findByText('firefox')).toBeInTheDocument();
  });

  describe('switch of the platform after a search', () => {
    const switchToMac = () => fireEvent.click(screen.getByRole('radio', { name: 'macOS' }));
    /** The macOS answer stays out until the returned function is called. */
    const holdMac = () => {
      const base = fetchMock.getMockImplementation()!;
      let answer!: (r: Response) => void;
      const held = new Promise<Response>((resolve) => { answer = resolve; });
      fetchMock.mockImplementation((url: string) => (url.includes('platform=macos') ? held : base(url)));
      return (payload: unknown) => act(async () => { answer(jsonResponse(payload)); });
    };
    const settled = () => waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('platform=macos'))).toBe(true));
    const noMatch = () => screen.queryByText('No packages matched');

    it('takes the Windows rows and the index line away at once, and does not say "no match" before the answer', async () => {
      searchMock({ windows: { results: [CHROME], indexUpdatedAt: new Date().toISOString() } });
      renderPicker();
      const answerMac = holdMac();
      typeQuery('chrome');
      await screen.findByText('Google.Chrome');
      expect(screen.getByTestId('index-freshness')).toBeInTheDocument();

      // Every text that is drawn from the switch to the answer, also for one step only.
      const drawn: string[] = [];
      const observer = new MutationObserver((records) => {
        for (const r of records) for (const n of Array.from(r.addedNodes)) drawn.push(n.textContent ?? '');
      });
      observer.observe(document.body, { childList: true, subtree: true });
      switchToMac();
      expect(screen.queryByText('Google.Chrome')).toBeNull();
      expect(noMatch()).toBeNull();
      await settled();
      expect(screen.queryByText('Google.Chrome')).toBeNull();
      expect(noMatch()).toBeNull();
      observer.disconnect();
      expect(drawn.join('|')).not.toContain('No packages matched');

      // Back on Windows nothing of the search before is left either.
      fireEvent.click(screen.getByRole('radio', { name: 'Windows' }));
      expect(screen.queryByTestId('index-freshness')).toBeNull();
      switchToMac();
      await answerMac({ results: [] });
      await waitFor(() => expect(noMatch()).toBeInTheDocument());
    });

    it('takes the "degraded" line away at once', async () => {
      searchMock({ windows: { results: [], degraded: true } });
      renderPicker();
      holdMac();
      typeQuery('chrome');
      await screen.findByText(/Package search is unavailable right now/);
      switchToMac();
      expect(screen.queryByText(/Package search is unavailable right now/)).toBeNull();
      expect(noMatch()).toBeNull();
    });

    it('takes the error away at once', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({}, false)));
      renderPicker();
      holdMac();
      typeQuery('chrome');
      await screen.findByText(/Package search failed/);
      switchToMac();
      expect(screen.queryByText(/Package search failed/)).toBeNull();
      expect(noMatch()).toBeNull();
    });
  });

  it('removes a selected method chip', () => {
    const methods: SelectedPackageMethod[] = [
      { platform: 'windows', kind: 'winget', packageId: 'Google.Chrome' },
      { platform: 'macos', kind: 'homebrew_cask', packageId: 'firefox' },
    ];
    searchMock({});
    const { onChange } = renderPicker(methods);

    fireEvent.click(screen.getByRole('button', { name: 'Remove Google.Chrome' }));
    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({ packageId: 'firefox' }),
    ]);
  });

  it('shows the manual-entry hint when the search index reports degraded', async () => {
    searchMock({ windows: { results: [], degraded: true } });
    renderPicker();

    typeQuery('chrome');
    expect(
      await screen.findByText(/Package search is unavailable/i),
    ).toBeInTheDocument();
  });

  it('surfaces a failed search without throwing', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'boom' }, false, 500));
    renderPicker();

    typeQuery('chrome');
    expect(await screen.findByText(/Package search failed/i)).toBeInTheDocument();
  });

  describe('manual entry', () => {
    const openManual = () =>
      fireEvent.click(screen.getByRole('button', { name: /Enter a package ID manually/i }));

    it('validates the package id against the winget rules', async () => {
      searchMock({});
      const { onChange } = renderPicker();
      openManual();

      fireEvent.change(screen.getByLabelText('Package ID'), { target: { value: 'bad id' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add package' }));

      expect(await screen.findByText('Invalid winget package ID')).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
    });

    it('validates against the Homebrew rules for a brew kind', async () => {
      searchMock({});
      const { onChange } = renderPicker();
      fireEvent.click(screen.getByRole('radio', { name: 'macOS' }));
      openManual();

      fireEvent.change(screen.getByLabelText('Package ID'), { target: { value: '../escape' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add package' }));

      expect(await screen.findByText('Invalid Homebrew package name')).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
    });

    it('adds a valid manual entry with the platform implied by the kind', async () => {
      searchMock({});
      const { onChange } = renderPicker();
      fireEvent.click(screen.getByRole('radio', { name: 'macOS' }));
      openManual();

      fireEvent.change(screen.getByLabelText('Package type'), {
        target: { value: 'homebrew_formula' },
      });
      fireEvent.change(screen.getByLabelText('Package ID'), { target: { value: 'node@22' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add package' }));

      expect(onChange).toHaveBeenCalledWith([
        { platform: 'macos', kind: 'homebrew_formula', packageId: 'node@22' },
      ]);
    });
  });
});
