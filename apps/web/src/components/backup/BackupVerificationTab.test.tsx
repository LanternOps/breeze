import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BackupVerificationTab from './BackupVerificationTab';
import { readinessRiskText } from './readinessRiskText';
import { fetchWithAuth, useAuthStore, type Permission } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';
import { i18n, loadLocale } from '../../lib/i18n';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const deviceId = '11111111-1111-1111-1111-111111111111';

const mockVerifications = [
  {
    id: 'v-1',
    deviceId,
    verificationType: 'integrity',
    status: 'passed',
    startedAt: '2026-03-27T10:00:00Z',
    completedAt: '2026-03-27T10:00:05Z',
    filesVerified: 42,
    filesFailed: 0,
    sizeBytes: 1048576,
  },
];

const mockReadiness = {
  data: {
    devices: [
      {
        deviceId,
        readinessScore: 88,
        estimatedRtoMinutes: 15,
        estimatedRpoMinutes: 60,
        riskFactors: [],
      },
    ],
  },
};

/** The history as a table; the phone's cards say the same once more. */
const table = async () => within(await screen.findByRole('table'));
const signIn = (...permissions: Permission[]) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'a@example.com', name: 'A', permissions } as never });

describe('BackupVerificationTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '#backup';
    signIn({ resource: 'devices', action: 'execute' });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: mockVerifications });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse(mockReadiness);
      }
      if (url.includes('/backup/verify')) {
        return makeJsonResponse(
          { data: { verification: mockVerifications[0], readiness: null } },
          true,
          201
        );
      }
      return makeJsonResponse({});
    });
  });

  it('distinguishes running checks from verified files', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({
      data: [
        { ...mockVerifications[0], id: 'live', status: 'running', filesChecked: 12345, filesVerified: 0, completedAt: null, sizeBytes: null },
        mockVerifications[0],
      ],
    }));
    render(<BackupVerificationTab deviceId={deviceId} />);
    const history = await table();
    expect(history.getByText('12,345 checked')).toBeTruthy();
    expect(history.getByText('Files OK')).toBeTruthy();
    expect(history.getByText('42')).toBeTruthy();
  });

  it.each([
    ['answered that the read failed', () => makeJsonResponse({ data: [], readFailed: true }), () => makeJsonResponse({ data: { devices: [], readFailed: true } })],
    ['answered with an error', () => makeJsonResponse({}, false), () => makeJsonResponse({}, false)],
  ])('says that the history could not be read when the API %s', async (_name, list, readiness) => {
    fetchMock.mockImplementation(async (input) => (String(input).includes('/verifications') ? list() : readiness()));
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(await screen.findByTestId('verification-history-error')).toHaveTextContent('verification history could not be read');
    expect(screen.getByTestId('verification-readiness-error')).toHaveTextContent('recovery readiness could not be read');
    expect(screen.queryByText(/No verification history/)).toBeNull();
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByTestId('verification-history-error-retry'));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
  });

  it('shows nothing of one device under another, also when its answer comes late', async () => {
    const other = '22222222-2222-2222-2222-222222222222';
    let late!: (r: Response) => void;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(other)) return makeJsonResponse({ data: [], readFailed: true });
      if (url.includes('/verifications')) return new Promise<Response>((resolve) => { late = resolve; });
      return makeJsonResponse(mockReadiness);
    });
    const { rerender } = render(<BackupVerificationTab deviceId={deviceId} />);
    rerender(<BackupVerificationTab deviceId={other} />);
    await screen.findByTestId('verification-history-error');
    await act(async () => late(makeJsonResponse({ data: mockVerifications })));
    expect(screen.queryByText('Passed')).toBeNull();
    expect(screen.queryByText('88')).toBeNull();
  });

  it('keeps the history on screen when a refresh could not read it', async () => {
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect((await table()).getByText('Passed')).toBeTruthy();
    fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input).includes('/verifications')
      ? { data: [], readFailed: true } : mockReadiness));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('verification-history-error')).toBeTruthy();
    expect((await table()).getByText('Passed')).toBeTruthy();
  });

  it('writes the times of the checks in the zone that it is given', async () => {
    fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input).includes('/verifications')
      ? { data: [{ ...mockVerifications[0], startedAt: '2026-03-30T01:00:00Z' }] } : mockReadiness));
    render(<BackupVerificationTab deviceId={deviceId} timezone="America/New_York" />);
    await table();
    expect(screen.getByTestId('device-verifications')).toHaveTextContent(/Mar 29, 2026.*09:00 PM EDT/);
  });

  it('renders readiness score and verification history', async () => {
    render(<BackupVerificationTab deviceId={deviceId} />);

    await screen.findByText('88');
    expect((await table()).getByText('Passed')).toBeTruthy();
    expect((await table()).getByText('42')).toBeTruthy();
  });

  it('labels the Test restore action Beta and leaves the Integrity check unlabeled', async () => {
    render(<BackupVerificationTab deviceId={deviceId} />);

    await screen.findByText('88');
    const testRestore = screen.getByRole('button', { name: /Test restore/i });
    expect(within(testRestore).getByTestId('maturity-badge-backup_test_restore')).toBeTruthy();
    const integrity = screen.getByRole('button', { name: /Integrity check/i });
    expect(within(integrity).queryByTestId('maturity-badge-backup_test_restore')).toBeNull();
  });

  it('shows the API risk sentence, not the humanized risk code', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: mockVerifications });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse({
          data: {
            devices: [
              {
                deviceId,
                readinessScore: 80,
                riskFactors: [
                  { code: 'restore_test_missing', severity: 'medium', message: 'No restore test has run in the last 30 days.' },
                ],
              },
            ],
          },
        });
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} />);

    expect(await screen.findByText('No restore test has run in the last 30 days.')).toBeTruthy();
    expect(screen.queryByText('restore test missing')).toBeNull();
  });

  it('says how high each risk is in a word, and gives each level its own hue (V3)', async () => {
    const risk = (severity: string) => ({ code: `risk_${severity}`, severity, message: `Sentence of ${severity}.` });
    fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input).includes('recovery-readiness')
      ? { data: { devices: [{ deviceId, readinessScore: 20, riskFactors: ['high', 'medium', 'low', 'toString'].map(risk) }] } }
      : { data: [] }));
    render(<BackupVerificationTab deviceId={deviceId} />);
    const items = within(await screen.findByTestId('backup-risk-factors')).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'High risk: Sentence of high.', 'Medium risk: Sentence of medium.', 'Low risk: Sentence of low.', 'Sentence of toString.',
    ]);
    // The severity colours of the product: one hue for each level, not two strengths of one.
    expect(items.slice(0, 3).map((item) => /bg-([a-z]+)-500/.exec(item.className)?.[1])).toEqual(['orange', 'yellow', 'sky']);
  });

  it('says each known risk in the language of the person, and the sentence of the server for another one', async () => {
    const known = [
      'no_verification_history', 'recent_verification_failure', 'stale_verification', 'rto_above_target', 'restore_test_missing',
      'bare_metal_evidence_unavailable', 'bare_metal_recovery_failed', 'bare_metal_rehearsal_stale', 'bare_metal_rto_above_target',
    ];
    const factor = (code: string) => ({ code, severity: 'medium', message: `English ${code}.`, count: 2, days: 45, minutes: 1 });
    fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input).includes('/backup/recovery-readiness')
      ? { data: { devices: [{ deviceId, readinessScore: 20, riskFactors: [...known.map(factor), factor('from_a_newer_server'), factor('toString')] }] } }
      : { data: mockVerifications }));
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      render(<BackupVerificationTab deviceId={deviceId} />);
      const shown = (await screen.findByTestId('backup-risk-factors')).textContent ?? '';
      expect(shown).toContain('In den letzten 30 Tagen wurde kein Wiederherstellungstest ausgeführt.');
      expect(shown).toContain('Die letzte Überprüfung ist 45 Tage alt.');
      expect(shown).toContain('2 der letzten Überprüfungen sind fehlgeschlagen.');
      expect(shown).toContain('Wiederherstellungen dauern im Durchschnitt 1 Minute.');
      expect(shown.match(/English \w+/g)).toEqual(['English from_a_newer_server', 'English toString']);
      expect(shown).not.toContain('riskFactor');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  // The codes with a number, the field that holds it, and what the page says for one and for 1234.
  it.each([
    ['recent_verification_failure', 'count', '1 recent verification run failed.', '1,234 recent verification runs failed.'],
    ['stale_verification', 'days', 'The last verification is 1 day old.', 'The last verification is 1,234 days old.'],
    ['rto_above_target', 'minutes', 'Restores take 1 minute on average.', 'Restores take 1,234 minutes on average.'],
    ['bare_metal_recovery_failed', 'count', '1 recent bare-metal rebuild failed before the latest success.', '1,234 recent bare-metal rebuilds failed before the latest success.'],
    ['bare_metal_rehearsal_stale', 'days', 'The last successful bare-metal rebuild is 1 day old.', 'The last successful bare-metal rebuild is 1,234 days old.'],
    ['bare_metal_rto_above_target', 'minutes', 'The slowest recent bare-metal rebuild took 1 minute.', 'The slowest recent bare-metal rebuild took 1,234 minutes.'],
  ])('puts the number of %s (%s) into the text of every language, and gives the sentence of the server without one', async (code, field, one, many) => {
    const factor = (extra: object) => ({ code, severity: 'medium', message: 'Server sentence 7.', ...extra });
    expect(readinessRiskText(factor({ [field]: 1 }), i18n.t)).toBe(one);
    expect(readinessRiskText(factor({ [field]: 1234 }), i18n.t)).toBe(many);
    for (const locale of ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const) {
      await loadLocale(locale);
      const t = i18n.getFixedT(locale, 'backup');
      const texts = [1, 5].map((value) => readinessRiskText(factor({ [field]: value }), t));
      expect(texts[0], locale).toMatch(/\b1\b/);
      expect(texts[1], locale).toMatch(/\b5\b/);
      // A factor that was stored before the field was there, or one with something else in it.
      for (const old of [{}, { [field]: null }, { [field]: '5' }]) expect(readinessRiskText(factor(old), t), locale).toBe('Server sentence 7.');
    }
  });

  it('says whether the latest bare-metal rebuild failed or an earlier one', async () => {
    const failed = (severity: string) => ({ code: 'bare_metal_recovery_failed', severity, ...(severity === 'medium' && { count: 2 }) });
    for (const [severity, text] of [['high', 'The most recent bare-metal rebuild failed.'], ['medium', '2 recent bare-metal rebuilds failed before the latest success.']] as const) {
      fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input).includes('/backup/recovery-readiness')
        ? { data: { devices: [{ deviceId, readinessScore: 20, riskFactors: [failed(severity)] }] } }
        : { data: mockVerifications }));
      const { unmount } = render(<BackupVerificationTab deviceId={deviceId} />);
      expect(await screen.findByText(text)).toBeInTheDocument();
      unmount();
    }
  });

  it('shows the failure reason in verification history', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({
          data: [
            {
              ...mockVerifications[0],
              id: 'v-failed',
              status: 'failed',
              filesVerified: 0,
              filesFailed: 1,
              details: {
                reason: 'sessionbroker: command timed out', errorDetail: 'Verification detail',
              },
            },
          ],
        });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse(mockReadiness);
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} />);

    const history = await table();
    expect(history.getByText('Failed')).toBeTruthy();
    expect(history.getByText('sessionbroker: command timed out')).toBeTruthy();
    expect(history.getByText('Verification detail').closest('details')).toBeTruthy();
  });

  it('shows the reason on a partial verification (#6561)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({
          data: [
            {
              ...mockVerifications[0],
              id: 'v-partial',
              status: 'partial',
              filesVerified: 2,
              filesFailed: 1,
              details: {
                reason: 'manifest not found: snapshot snap-1',
              },
            },
          ],
        });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse(mockReadiness);
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} />);

    expect((await table()).getByText('manifest not found: snapshot snap-1')).toBeTruthy();
  });

  it('formats sizes with the same auto units as the rest of the tab, not "5,120.0 MB" (#7213)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: [{ ...mockVerifications[0], sizeBytes: 5 * 1024 ** 3 }] });
      }
      if (url.includes('/backup/recovery-readiness')) return makeJsonResponse(mockReadiness);
      return makeJsonResponse({});
    });
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect((await table()).getByText('5.00 GB')).toBeTruthy();
    expect(screen.queryByText(/MB/)).toBeNull();
  });

  it('shows loading state initially', () => {
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(screen.getByText('Loading verification data...')).toBeTruthy();
  });

  it('triggers integrity check on button click', async () => {
    render(<BackupVerificationTab deviceId={deviceId} />);

    await screen.findByText('88');
    fireEvent.click(screen.getByRole('button', { name: /integrity check/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/backup/verify',
        expect.objectContaining({ method: 'POST' })
      );
    });
  });

  it('renders empty state when no verifications exist', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: [] });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse({ data: { devices: [] } });
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(
      await screen.findAllByText('No verification history. Run a verification to check backup integrity.')
    ).toHaveLength(2);
  });

  it('disables verification actions and shows an offline message when the device is offline', async () => {
    render(<BackupVerificationTab deviceId={deviceId} deviceStatus="offline" />);

    await screen.findByText('Device is offline. Verification requires a connected agent.');
    expect(screen.getByRole('button', { name: /integrity check/i }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: /test restore/i }).hasAttribute('disabled')).toBe(true);
  });

  it('does not call an updating device offline (#13805)', async () => {
    render(<BackupVerificationTab deviceId={deviceId} deviceStatus="updating" />);

    await screen.findByText("Verification starts only when the device's status is Online. Try again when it is.");
    expect(screen.queryByText(/Device is offline/)).toBeNull();
    // The API refuses verification for any status but online, so the actions stay disabled.
    expect(screen.getByRole('button', { name: /integrity check/i }).hasAttribute('disabled')).toBe(true);
  });

  it('shows an explicit dispatch failure message and keeps retry actions available', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: mockVerifications });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse(mockReadiness);
      }
      if (url.includes('/backup/verify')) {
        return makeJsonResponse({ error: 'Queue unavailable' }, false, 502);
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} deviceStatus="online" />);

    await screen.findByText('88');
    fireEvent.click(screen.getByRole('button', { name: /integrity check/i }));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'Integrity Check could not be started: Queue unavailable',
    })));
    expect(screen.getByRole('button', { name: /integrity check/i }).hasAttribute('disabled')).toBe(false);
  });

  const serveVerify = (verify: () => Response | Promise<Response>, history: () => unknown[] = () => mockVerifications) =>
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/verify') return verify();
      return makeJsonResponse(url.includes('/verifications') ? { data: history() } : mockReadiness);
    });
  const press = async (name: RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

  it.each([
    ['running', 'success', 'Test Restore started. The history below shows how it ends.'],
    ['failed', 'warning', 'Test Restore ended at once: Failed. The history below says why.'],
  ])('announces what became of a check that the server calls %s', async (status, type, message) => {
    serveVerify(() => makeJsonResponse({ data: { verification: { ...mockVerifications[0], status } } }, true, 201));
    render(<BackupVerificationTab deviceId={deviceId} />);
    await press(/Test Restore/);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type, message })));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('does not claim that a check did not start when no answer came, and reads the history again', async () => {
    let history: unknown[] = [];
    serveVerify(() => { history = [{ ...mockVerifications[0], status: 'pending' }]; throw new TypeError('Failed to fetch'); }, () => history);
    render(<BackupVerificationTab deviceId={deviceId} />);
    await press(/Integrity Check/);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning', message: 'No answer came for Integrity Check, so whether it started is not known. The history below was read again.',
    }));
    expect((await table()).getByText('Pending')).toBeTruthy();
  });

  it('offers no check to a person who may not run anything on devices, and still shows the history', async () => {
    signIn({ resource: 'devices', action: 'read' });
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect((await table()).getByText('Passed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Integrity Check|Test Restore/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
  });

  it('sorts the history, and brings the order back after a reload', async () => {
    serveVerify(() => makeJsonResponse({}), () => [
      { ...mockVerifications[0], id: 'a', filesVerified: 7 }, { ...mockVerifications[0], id: 'b', filesVerified: 3 }, { ...mockVerifications[0], id: 'c', filesVerified: 5 },
    ]);
    const files = async () => (await table()).getAllByRole('row').slice(1).map((row) => within(row).getByText(/^[357]$/).textContent);
    const { unmount } = render(<BackupVerificationTab deviceId={deviceId} />);
    expect(await files()).toEqual(['7', '3', '5']);
    fireEvent.click(screen.getByTestId('device-verifications-table-sort-filesOk'));
    await waitFor(async () => expect(await files()).toEqual(['3', '5', '7']));
    expect(window.location.hash).toMatch(/^#backup&.*checks\.sort=/);
    unmount();
    // The order comes from the address, not from the preference of the person.
    window.localStorage.clear();
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(await files()).toEqual(['3', '5', '7']);
  });

  it('calls 50 checks the whole history and sorts them', async () => {
    serveVerify(() => makeJsonResponse({}), () => Array.from({ length: 50 }, (_, i) => ({ ...mockVerifications[0], id: `v-${i}` })));
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(await screen.findByTestId('device-verifications-table-sort-filesOk')).toBeTruthy();
    expect(screen.queryByTestId('verification-history-limit')).toBeNull();
  });

  it('keeps reading the history until the check ends', async () => {
    let status = 'running';
    serveVerify(() => makeJsonResponse({}), () => [{ ...mockVerifications[0], status }]);
    vi.useFakeTimers();
    try {
      render(<BackupVerificationTab deviceId={deviceId} />);
      await act(async () => vi.advanceTimersByTimeAsync(0));
      // The first repeated read still finds it running.
      await act(async () => vi.advanceTimersByTimeAsync(3100));
      expect(fetchMock.mock.calls).toHaveLength(4);
      expect(within(screen.getByRole('table')).getByText('Running')).toBeTruthy();
      status = 'passed';
      await act(async () => vi.advanceTimersByTimeAsync(3100));
      expect(within(screen.getByRole('table')).getByText('Passed')).toBeTruthy();
      const reads = fetchMock.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(fetchMock.mock.calls).toHaveLength(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('reads the history again', () => {
    const running = (id: string) => ({ ...mockVerifications[0], id, status: 'running' });
    const passed = (id: string) => ({ ...mockVerifications[0], id, status: 'passed' });
    const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/verifications')).length;
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const hide = (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const start = () => makeJsonResponse({ data: { verification: running('new') } }, true, 201);
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => {
      vi.useRealTimers();
      Reflect.deleteProperty(document, 'hidden');
    });

    it('until the started check has ended, also when the first read after the start failed', async () => {
      let history: () => unknown[] = () => [passed('old')];
      serveVerify(() => { history = () => { throw new TypeError('Failed to fetch'); }; return start(); }, () => history());
      render(<BackupVerificationTab deviceId={deviceId} />);
      await pass(0);
      fireEvent.click(screen.getByRole('button', { name: /Integrity Check/ }));
      await pass(0);
      expect(screen.getByTestId('verification-history-error')).toBeTruthy();
      history = () => [running('new'), passed('old')];
      await pass(3000);
      expect(within(screen.getByRole('table')).getByText('Running')).toBeTruthy();
      history = () => [passed('new'), passed('old')];
      await pass(3000);
      expect(within(screen.getByRole('table')).queryByText('Running')).toBeNull();
      const before = reads();
      await pass(600_000);
      expect(reads()).toBe(before);
    });

    it('not while the tab is hidden, and never twice at once', async () => {
      serveVerify(start, () => [running('new')]);
      render(<BackupVerificationTab deviceId={deviceId} />);
      await pass(0);
      hide(true);
      await pass(600_000);
      expect(reads()).toBe(1);
      const served = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input, init) => (String(input).includes('/verifications') ? new Promise(() => {}) : served(input, init)));
      hide(false);
      await pass(60_000);
      expect(reads()).toBe(2);
    });

    it('more slowly after a while, then says that it stopped, and reads on when asked', async () => {
      serveVerify(start, () => [running('new')]);
      render(<BackupVerificationTab deviceId={deviceId} />);
      await pass(0);
      await pass(120_000);
      const fast = reads();
      await pass(60_000);
      expect(reads() - fast).toBe(4);
      expect(screen.queryByTestId('verification-reading-stopped')).toBeNull();
      await pass(3_600_000);
      expect(screen.getByTestId('verification-reading-stopped')).toHaveTextContent('A check has not ended yet, but this page stopped reading the history.');
      const stopped = reads();
      await pass(3_600_000);
      expect(reads()).toBe(stopped);
      fireEvent.click(screen.getByRole('button', { name: 'Read again' }));
      await pass(3000);
      expect(reads()).toBe(stopped + 2);
      expect(screen.queryByTestId('verification-reading-stopped')).toBeNull();
    });

    it('not for a running check that the list does not show', async () => {
      serveVerify(start, () => [...Array.from({ length: 50 }, (_, i) => passed(`c-${i}`)), running('hidden')]);
      render(<BackupVerificationTab deviceId={deviceId} />);
      await pass(0);
      await pass(60_000);
      expect(reads()).toBe(1);
    });
  });

  it.each([
    ['its start', () => makeJsonResponse({ data: { verification: mockVerifications[0] } }, true, 201)],
    ['its end at once', () => makeJsonResponse({ data: { verification: { ...mockVerifications[0], status: 'failed' } } }, true, 201)],
    ['its refusal', () => makeJsonResponse({ error: 'No' }, false, 400)],
    ['its unknown outcome', () => makeJsonResponse(null, false, 504)],
  ])('says nothing of %s once the header stands on another organization', async (_name, answer) => {
    let end: ((response: Response) => void) | undefined;
    serveVerify(() => new Promise((resolve) => { end = resolve; }));
    useOrgStore.setState({ currentOrgId: 'org-1' });
    try {
      render(<BackupVerificationTab deviceId={deviceId} />);
      await press(/Integrity Check/);
      await waitFor(() => expect(end).toBeTypeOf('function'));
      act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
      const before = fetchMock.mock.calls.length;
      await act(async () => end!(answer()));
      await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
      expect(showToast).not.toHaveBeenCalled();
    } finally {
      useOrgStore.setState({ currentOrgId: null });
    }
  });

  it('says that the history could not be read either when nothing answers', async () => {
    let down = false;
    fetchMock.mockImplementation(async (input) => {
      if (down || String(input) === '/backup/verify') { down = true; throw new TypeError('Failed to fetch'); }
      return makeJsonResponse(String(input).includes('/verifications') ? { data: mockVerifications } : mockReadiness);
    });
    render(<BackupVerificationTab deviceId={deviceId} />);
    await press(/Integrity Check/);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning', message: 'No answer came for Integrity Check, so whether it started is not known. The history could not be read again.',
    }));
  });

  it('does not tell a person to run a check that they may not run', async () => {
    signIn({ resource: 'devices', action: 'read' });
    serveVerify(() => makeJsonResponse({}), () => []);
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(await screen.findByText('No verification history.')).toBeTruthy();
    expect(screen.queryByText(/Run a verification/)).toBeNull();
  });

  it('writes the start of a check as the other times of the device page, and names the zone (SB20)', async () => {
    serveVerify(() => makeJsonResponse({}), () => [{ ...mockVerifications[0], startedAt: '2027-01-01T20:27:32.000Z' }]);
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect((await screen.findAllByText(/^(Dec 31|Jan [12]), 202[67], \d{2}:27 [AP]M \S+$/)).length).toBeGreaterThan(0);
  });

  it('says that it holds the newest 50 checks only, and offers no order over a part', async () => {
    serveVerify(() => makeJsonResponse({}), () => Array.from({ length: 51 }, (_, i) => ({ ...mockVerifications[0], id: `v-${i}` })));
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(await screen.findByTestId('verification-history-limit')).toHaveTextContent('These are the newest 50 checks');
    expect(screen.queryByTestId('device-verifications-table-sort-filesOk')).toBeNull();
  });

  it('keeps the newer answer when an older one comes after it', async () => {
    const answers: ((r: Response) => void)[] = [];
    fetchMock.mockImplementation(async (input) => (String(input).includes('/verifications')
      ? new Promise<Response>((resolve) => { answers.push(resolve); }) : makeJsonResponse(mockReadiness)));
    render(<BackupVerificationTab deviceId={deviceId} />);
    await waitFor(() => expect(answers).toHaveLength(1));
    await act(async () => answers[0]!(makeJsonResponse({ data: mockVerifications })));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(answers).toHaveLength(3));
    await act(async () => answers[2]!(makeJsonResponse({ data: [{ ...mockVerifications[0], status: 'failed' }] })));
    await act(async () => answers[1]!(makeJsonResponse({ data: mockVerifications })));
    expect((await table()).getByText('Failed')).toBeTruthy();
    expect((await table()).queryByText('Passed')).toBeNull();
  });
});
