import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
import { browserTimezone } from '@/lib/defaultTimezone';
import AnomalyEpisodeCard from './AnomalyEpisodeCard';
import CancelRestartButton from './CancelRestartButton';
import DeviceAlertHistory from './DeviceAlertHistory';
import DeviceChangeHistoryTab from './DeviceChangeHistoryTab';
import DeviceIpHistoryTab from './DeviceIpHistoryTab';
import { DeviceTimezoneProvider, DeviceZoneNote } from './deviceTimezone';
import RebootScheduledBadge from './RebootScheduledBadge';
import ReliabilityBaselineDialog from './ReliabilityBaselineDialog';
import { toRecordDevice } from './deviceRecordRead';
import SourcesFooter from './hardware/SourcesFooter';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ can: () => true, permissions: [] }),
}));
vi.mock('../../lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/permissions')>()),
  usePermissions: () => ({ can: () => true, permissions: [] }),
}));

const ZONE = 'Asia/Kolkata';
const AT = '2099-03-03T20:59:00.000Z';
const fetchMock = vi.mocked(fetchWithAuth);
const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const inZone = (ui: ReactElement) =>
  render(<DeviceTimezoneProvider value={ZONE}>{ui}</DeviceTimezoneProvider>);
/** The clock of the site: 2:29 on the day after. */
const SITE_CLOCK = /2:29/;
const text = () => `${document.body.textContent} ${[...document.querySelectorAll('[title]')].map((e) => e.getAttribute('title')).join(' ')}`;

beforeEach(() => {
  // The clock of the two zones must differ for these tests to say something.
  expect(browserTimezone()).not.toBe(ZONE);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => answer({ data: [] }));
});
afterEach(() => vi.useRealTimers());

describe('toRecordDevice', () => {
  it('keeps the time zone of the site', () => {
    expect(toRecordDevice({ id: 'd1', siteTimezone: ZONE }).siteTimezone).toBe(ZONE);
  });
  it('has none where the site has none, or one that no clock knows', () => {
    expect(toRecordDevice({ id: 'd1' }).siteTimezone).toBeUndefined();
    expect(toRecordDevice({ id: 'd1', siteTimezone: 'Pacific Standard Time' }).siteTimezone).toBeUndefined();
  });
});

describe('the times of a device are on the clock of its site', () => {
  const base = { id: 'd1', hostname: 'pc-1', status: 'online', rebootScheduledAt: AT, quarantinedAt: AT } as never;
  const row = { id: 'r1', timestamp: AT, changeType: 'software', changeAction: 'added', subject: 'App' };
  const cases: [string, () => ReactElement, (() => void)?][] = [
    ['the badge of a booked restart', () => <RebootScheduledBadge {...(base as object)} />],
    ['a closed anomaly', () => (
      <AnomalyEpisodeCard deviceId="d1" compact onChanged={vi.fn()} episode={{ id: 'e1', status: 'resolved', closeReason: 'cleared', firstSeenAt: AT, lastSeenAt: AT, metricFamily: 'cpu', metricType: 'cpu', anomalyType: 'spike', severity: 'low' } as never} />
    )],
    ['the changes', () => <DeviceChangeHistoryTab deviceId="d1" />, () => fetchMock.mockImplementation(async () => answer({ changes: [row], data: [row], total: 1 }))],
    ['the sources of the hardware', () => <SourcesFooter sources={[{ source: 'storcli', status: 'ok' } as never]} lastCollectedAt={AT} />],
  ];
  it.each(cases)('%s', async (_name, ui, prepare) => {
    prepare?.();
    inZone(ui());
    await waitFor(() => expect(text()).toMatch(SITE_CLOCK));
  });

  it('the question before a restart is cancelled', () => {
    inZone(<CancelRestartButton device={base} name="pc-1" />);
    fireEvent.click(screen.getByTestId('device-cancel-restart'));
    expect(text()).toMatch(SITE_CLOCK);
  });

  it('leaves the clock of the browser where the site has no zone', () => {
    render(<RebootScheduledBadge {...(base as object)} />);
    expect(text()).toContain(formatDateTime(AT));
  });
});

describe('a day or a time that is picked is one of the site, and says so', () => {
  const sentence = `Times are in the time zone of the device: ${ZONE}`;

  it('the days of the IP history', async () => {
    inZone(<DeviceIpHistoryTab deviceId="d1" />);
    fireEvent.change(await screen.findByLabelText('Since'), { target: { value: '2025-01-01' } });
    fireEvent.change(screen.getByLabelText('Until'), { target: { value: '2025-01-31' } });
    await waitFor(() => {
      const query = new URL(String(fetchMock.mock.calls.at(-1)![0]), 'https://example.com').searchParams;
      expect(query.get('from')).toBe('2024-12-31T18:30:00.000Z');
      expect(query.get('to')).toBe('2025-01-31T18:29:59.999Z');
    });
    expect(screen.getByLabelText('Since')).toHaveAccessibleDescription(sentence);
    expect(screen.getByLabelText('Until')).toHaveAccessibleDescription(sentence);
  });

  it('the days of the alerts', async () => {
    render(<DeviceAlertHistory deviceId="d1" timezone={ZONE} />);
    expect(await screen.findByLabelText('From')).toHaveAccessibleDescription(sentence);
  });

  it('the time of finished work', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-03T20:59:30.000Z') });
    inZone(<ReliabilityBaselineDialog deviceId="d1" open onClose={vi.fn()} onSaved={vi.fn()} />);
    const when = screen.getByTestId('baseline-at');
    expect(when).toHaveValue('2026-03-04T02:29');
    expect(when).toHaveAttribute('max', '2026-03-04T02:29');
    expect(when).toHaveAttribute('min', '2026-02-02T02:30');
    expect(when).toHaveAccessibleDescription(sentence);
    fireEvent.change(when, { target: { value: '2026-03-04T01:00' } });
    fireEvent.change(screen.getByTestId('baseline-reason'), { target: { value: 'reimaged' } });
    fireEvent.click(screen.getByTestId('baseline-save'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)).baselineAt).toBe('2026-03-03T19:30:00.000Z');
  });

  it('says nothing where the zone is that of the browser, or is not known', () => {
    const { container, rerender } = render(<DeviceZoneNote zone={browserTimezone()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<DeviceZoneNote zone={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
