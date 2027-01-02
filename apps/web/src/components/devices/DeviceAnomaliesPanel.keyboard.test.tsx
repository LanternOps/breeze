import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceAnomaliesPanel from './DeviceAnomaliesPanel';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

// A partner's person with every right; what others see is in the *.readers.test.tsx files.
const signedIn = vi.hoisted(() => ({
  user: { permissions: [{ resource: '*', action: '*' }] },
  tokens: { accessToken: `x.${btoa('{"scope":"partner"}')}.x` },
}));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: (select: (state: unknown) => unknown) => select(signedIn) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

const flag = (enabled: boolean) => ({ flag: 'f', enabled, defaultEnabled: false, source: 'org_settings' });
const FLAGS = json({ mlFeatureFlags: {
  'ml.anomalies.enabled': flag(true), 'ml.remediation_suggestions.enabled': flag(false), 'ml.anomalies.v1_shadow.enabled': flag(false),
} });

const episode = (id: string, over: Record<string, unknown> = {}) => ({
  id, orgId: 'org-1', deviceId: 'dev-1', episodeKey: `device_metrics:spike:${id}`, sourceTable: 'device_metrics',
  anomalyType: 'spike', metricFamily: id, metricNames: ['cpu_percent'], status: 'open', closeReason: null,
  firstSeenAt: '2026-06-18T12:00:00.000Z', lastSeenAt: '2026-06-18T12:10:00.000Z', bucketCount: 2,
  peakValue: 96.4, peakMetricName: 'cpu_percent', peakBaselineValue: 42.2, peakScore: 8.1, peakAt: '2026-06-18T12:05:00.000Z',
  recurrenceCount: 0, attribution: null, linkedAlertId: null, snoozedUntil: null, resolvedAt: null, resolvedByUserId: null,
  note: null, createdAt: '2026-06-18T12:00:00.000Z', updatedAt: '2026-06-18T12:10:00.000Z',
  durationSeconds: 600, ongoing: true, promoted: false, snoozed: false, rangeMin: 90, rangeMax: 96.4,
  peakAnomalyId: `${id}-peak`, deviceLastSeenAt: null, ...over,
});
const list = (...rows: unknown[]) => json({ data: rows, focusedEpisodeId: null });
const closed = { status: 'resolved', closeReason: 'user', ongoing: false };

/** Each read of a list and each change waits here until the test answers it. */
interface Held { url: string; status: string | null; signal?: AbortSignal | null; answer(r: Response): Promise<void> }
let reads: Held[];
let changes: Held[];
const card = (id: string) => screen.queryByTestId(`anomaly-episode-${id}`);
const button = (name: string | RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: 'org-1' });
  reads = [];
  changes = [];
  fetchMock.mockImplementation((input, init) => {
    const url = String(input);
    if (url === '/config/ml-feature-flags') return Promise.resolve(FLAGS);
    if (url.endsWith('limit=1')) return Promise.resolve(list());
    return new Promise<Response>((resolve) => {
      const held: Held = {
        url, status: new URLSearchParams(url.split('?')[1]).get('status'), signal: init?.signal,
        answer: async (r) => { await act(async () => { resolve(r); }); },
      };
      (init?.method === 'PATCH' ? changes : reads).push(held);
    });
  });
});

async function open(...rows: unknown[]) {
  const user = userEvent.setup();
  render(<DeviceAnomaliesPanel deviceId="dev-1" />);
  await waitFor(() => expect(reads).toHaveLength(1));
  await reads[0]!.answer(list(...rows));
  return user;
}

describe('the controls of the anomalies tab', () => {
  it('Refresh keeps the anomalies and the focus, and takes no second press', async () => {
    const user = await open(episode('cpu'));
    const refresh = button('Refresh anomalies');
    refresh.focus();
    await user.keyboard('{Enter}');
    expect(reads).toHaveLength(2);
    expect(refresh).toHaveAttribute('aria-disabled', 'true');
    expect(card('cpu')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(reads).toHaveLength(2);
    await reads[1]!.answer(list(episode('ram')));
    expect(card('ram')).toBeInTheDocument();
    expect(card('cpu')).toBeNull();
    expect(refresh).toHaveFocus();
  });

  it('a failed Refresh keeps the anomalies and says so', async () => {
    const user = await open(episode('cpu'));
    button('Refresh anomalies').focus();
    await user.keyboard('{Enter}');
    await reads[1]!.answer(json({ error: 'no' }, 500));
    expect(card('cpu')).toBeInTheDocument();
    expect(screen.getByTestId('device-anomalies-stale')).toBeInTheDocument();
    expect(button('Refresh anomalies')).toHaveFocus();
  });

  it('a failed first read offers Retry and keeps the controls', async () => {
    render(<DeviceAnomaliesPanel deviceId="dev-1" />);
    await waitFor(() => expect(reads).toHaveLength(1));
    await reads[0]!.answer(json({ error: 'no' }, 500));
    expect(screen.getByTestId('device-anomalies-error')).toBeInTheDocument();
    expect(button('Refresh anomalies')).toBeInTheDocument();
    expect(screen.queryByText('No open anomalies')).toBeNull();
  });

  it('a filter keeps the focus, says which one is on, and the answer of the filter before is not drawn', async () => {
    const user = await open(episode('cpu'));
    expect(button('Open')).toHaveAttribute('aria-pressed', 'true');
    button('Recently closed').focus();
    await user.keyboard('{Enter}');
    expect(button('Recently closed')).toHaveAttribute('aria-pressed', 'true');
    expect(button('Open')).toHaveAttribute('aria-pressed', 'false');
    await user.tab();
    expect(button('All')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(reads.map((r) => r.status)).toEqual(['open', 'closed', 'all']);
    await reads[2]!.answer(list(episode('ram')));
    await reads[1]!.answer(list(episode('disk', closed)));
    expect(card('ram')).toBeInTheDocument();
    expect(card('disk')).toBeNull();
    expect(button('All')).toHaveFocus();
  });

  it('"Show recently closed" leaves the focus in the panel', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/config/ml-feature-flags') return FLAGS;
      return url.includes('status=closed') ? list(episode('disk', closed)) : list();
    });
    const user = userEvent.setup();
    render(<DeviceAnomaliesPanel deviceId="dev-1" />);
    (await screen.findByRole('button', { name: 'Show recently closed' })).focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('anomaly-episode-disk')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Metric Anomalies' })).toHaveFocus());
  });
});

describe('the buttons of an anomaly', () => {
  it('say which anomaly they are for', async () => {
    await open(episode('cpu'), episode('ram'), episode('disk', { ...closed, status: 'dismissed', snoozed: true, snoozedUntil: '2026-06-25T12:00:00.000Z', promoted: true, linkedAlertId: 'alert-1' }));
    const names = (id: string) => [...card(id)!.querySelectorAll('button, a')].map((el) => el.getAttribute('aria-label'));
    const headline = (id: string) => card(id)!.querySelector('p')!.textContent!;
    expect(headline('cpu')).not.toBe(headline('ram'));
    for (const id of ['cpu', 'ram']) {
      expect(names(id)).toEqual(['2 detections', 'Dismiss for 7 days', 'Resolve', 'Promote to alert'].map((word) => `${word}: ${headline(id)}`));
    }
    expect(names('disk')).toEqual(['Open alert', '2 detections', 'Stop snoozing'].map((word) => `${word}: ${headline('disk')}`));
  });

  it('the detections say whether they are open', async () => {
    const user = await open(episode('cpu'));
    const chip = screen.getByTestId('anomaly-episode-chip-detections');
    expect(chip).toHaveAttribute('data-print', 'keep');
    expect(chip).toHaveAttribute('aria-expanded', 'false');
    chip.focus();
    await user.keyboard('{Enter}');
    expect(chip).toHaveAttribute('aria-expanded', 'true');
  });

  it('Resolve keeps the focus while it runs, takes no second press, and then goes to the next anomaly', async () => {
    const user = await open(episode('cpu'), episode('ram'));
    button(/^Resolve: CPU/).focus();
    await user.keyboard('{Enter}');
    expect(button(/^Resolve: CPU/)).toHaveAttribute('aria-disabled', 'true');
    expect(button(/^Resolve: CPU/)).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.click(button(/^Dismiss for 7 days: CPU/));
    expect(changes).toHaveLength(1);
    button(/^Resolve: CPU/).focus();
    await changes[0]!.answer(json({ data: episode('cpu', closed), meta: {} }));
    expect(card('cpu')).toBeNull();
    await waitFor(() => expect(card('ram')!.querySelector('[data-testid="anomaly-episode-chip-detections"]')).toHaveFocus());
  });

  it('a refused Resolve keeps the focus and can be pressed again', async () => {
    const user = await open(episode('cpu'));
    button(/^Resolve: CPU/).focus();
    await user.keyboard('{Enter}');
    await changes[0]!.answer(json({ error: 'no' }, 500));
    expect(button(/^Resolve: CPU/)).toHaveFocus();
    expect(button(/^Resolve: CPU/)).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('a list read before the change does not bring the anomaly back', async () => {
    const user = await open(episode('cpu'), episode('ram'));
    button(/^Resolve: CPU/).focus();
    await user.keyboard('{Enter}');
    await user.click(button('Refresh anomalies'));
    expect(reads).toHaveLength(2);
    await changes[0]!.answer(json({ data: episode('cpu', closed), meta: {} }));
    await reads[1]!.answer(list(episode('cpu'), episode('ram')));
    expect(card('cpu')).toBeNull();
    expect(reads).toHaveLength(3);
    await reads[2]!.answer(list(episode('ram')));
    expect(card('ram')).toBeInTheDocument();
  });

  it('the last anomaly resolved leaves the focus on the heading', async () => {
    const user = await open(episode('cpu'));
    button(/^Resolve: CPU/).focus();
    await user.keyboard('{Enter}');
    await changes[0]!.answer(json({ data: episode('cpu', closed), meta: {} }));
    expect(screen.getByText('No open anomalies')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Metric Anomalies' })).toHaveFocus());
  });
});
