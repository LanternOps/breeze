import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DeviceDetailPage from './DeviceDetailPage';

const DEVICE_ID = '33333333-3333-3333-3333-333333333333';
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('../extensions/ExtensionSlotHost', () => ({
  useExtensionSlotDescriptors: () => [],
  default: () => null,
}));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: () => () => undefined }) }));
vi.mock('@/stores/aiStore', () => ({
  useAiStore: (selector: (s: Record<string, unknown>) => unknown) => selector({ setPageContext: () => undefined }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  window.location.hash = '';
  fetchWithAuthMock.mockImplementation(async (url: string) =>
    url === `/devices/${DEVICE_ID}`
      ? answer({
          id: DEVICE_ID, hostname: 'pc-1', osType: 'windows', status: 'online', orgId: 'org-1', siteId: 'site-1',
          siteTimezone: 'Asia/Kolkata', lastSeenAt: '2026-03-03T20:59:00.000Z', rebootScheduledAt: '2099-03-03T20:59:00.000Z',
        })
      : answer({}, 404));
});

it('hands the time zone of the site to the record and to what stands in its head', async () => {
  render(<DeviceDetailPage deviceId={DEVICE_ID} />);
  expect((await screen.findByTestId('device-reboot-scheduled')).title).toMatch(/3\/4\/2099, 2:29/);
  const lastSeen = screen.getByTestId('device-stat-last-seen');
  expect(`${lastSeen.title}${[...lastSeen.querySelectorAll('[title]')].map((e) => (e as HTMLElement).title).join('')}`).toMatch(/3\/4\/2026, 2:29/);
});

it('gives the Event log tab the sentence that names the zone', async () => {
  window.location.hash = '#eventlog';
  render(<DeviceDetailPage deviceId={DEVICE_ID} />);
  expect(await screen.findByTestId('device-logs-time-zone')).toHaveTextContent('Asia/Kolkata');
});
