import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { browserTimezone } from '@/lib/defaultTimezone';
import { fetchWithAuth } from '../../stores/auth';
import OperatorTaskActivityFeed from '../aiOperator/OperatorTaskActivityFeed';
import DeviceVaultStatus from '../backup/DeviceVaultStatus';
import ExternalBackupCard from '../backup/ExternalBackupCard';
import EarlierChats from '../endpointMessages/EarlierChats';
import PatchInstallHistory from '../patches/PatchInstallHistory';
import DeviceTicketsTab from '../tickets/DeviceTicketsTab';
import DeviceInfoTab from './DeviceInfoTab';
import { DeviceTimezoneProvider } from './deviceTimezone';
import TimeSyncEnforcement from './time/TimeSyncEnforcement';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ can: () => true, permissions: [] }),
}));
vi.mock('@/lib/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/featureFlags')>()),
  ENABLE_ENDPOINT_MESSAGING: true,
}));
vi.mock('./time/DeviceTimeSection', () => ({ default: () => null }));

const ZONE = 'Asia/Kolkata';
/** 20:59 on 3 March in UTC; 2:29 on 4 March at the site. */
const AT = '2026-03-03T20:59:00.000Z';
const ID = '22222222-2222-4222-8222-222222222222';
const fetchMock = vi.mocked(fetchWithAuth);

/** Answers by the start of the path; anything else is an empty list. */
const answer = (bodies: Record<string, unknown>) => fetchMock.mockImplementation(async (url) => {
  const hit = Object.keys(bodies).find((path) => String(url).startsWith(path));
  return Response.json(hit ? bodies[hit] : { data: [] });
});
const inZone = (ui: ReactElement) => render(<DeviceTimezoneProvider value={ZONE}>{ui}</DeviceTimezoneProvider>);
const text = () => `${document.body.textContent} ${[...document.querySelectorAll('[title]')].map((e) => e.getAttribute('title')).join(' ')}`;
const count = (part: RegExp) => text().match(new RegExp(part, 'g'))?.length ?? 0;
/** Every time on the page is the one of the site, this many times. */
const onlySiteClock = (times: number) => waitFor(() => {
  // The minutes of the clock of the site, and none of a zone of whole hours.
  expect(count(/:59/)).toBe(0);
  expect(count(/2:29/)).toBe(times);
});

beforeEach(() => {
  // The clock of the two zones must differ for these tests to say something.
  expect(browserTimezone()).not.toBe(ZONE);
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  fetchMock.mockReset();
  answer({});
});

describe('the Details tab', () => {
  const device = {
    hostname: 'pc-1', osType: 'macos', osVersion: '15', tags: [], status: 'online', helperVersion: '1.0.0',
    lastSeenAt: AT, enrolledAt: AT,
    batteryStatus: { present: true, reportedAt: AT },
    desktopAccess: { mode: 'user_session', checkedAt: AT },
    tccPermissions: { screenRecording: true, accessibility: true, fullDiskAccess: true, checkedAt: AT },
    controlPlaneBlock: { state: 'last_known', kind: 'captive_portal', host: 'example.com', firstSeenAt: AT, lastSeenAt: AT, reachableViaEch: false },
    updateOfferWithheldReason: 'os_below_minimum', updateOfferWithheldSince: AT,
    helperInstallIssue: 'awaiting_server_offer', helperInstallIssueSince: AT,
    watchdogInstall: { state: 'unsupported', errorClass: 'other', since: AT },
    logShipping: { state: 'failing', failingSince: AT, lastError: 'dns' },
    logsNotArriving: { since: AT },
    purchaseDate: '2026-03-03', customFields: { bought: '2026-03-03' },
  };
  const fields = { data: [{ id: 'f1', name: 'Bought', fieldKey: 'bought', type: 'date', options: null, required: false, defaultValue: null, deviceTypes: null }] };

  it('writes each time and each day of a moment on the clock of the site', async () => {
    answer({ [`/devices/${ID}`]: device, '/custom-fields': fields });
    inZone(<DeviceInfoTab deviceId={ID} />);
    await screen.findByText('Bought');
    // Last seen, enrolled, battery, desktop access, macOS permissions, the block and the missing logs.
    await onlySiteClock(7);
    // The days without a time: withheld update, helper, watchdog and log shipping.
    expect(count(/3\/4\/2026/)).toBe(4);
    expect(count(/3\/3\/2026|Mar 3, 2026/)).toBe(2);
  });

  it.each([ZONE, 'America/Los_Angeles'])('leaves a chosen day as it was chosen: %s', async (zone) => {
    answer({ [`/devices/${ID}`]: { ...device, updateOfferWithheldReason: null }, '/custom-fields': fields });
    render(<DeviceTimezoneProvider value={zone}><DeviceInfoTab deviceId={ID} /></DeviceTimezoneProvider>);
    expect((await screen.findByText('Bought')).parentElement).toHaveTextContent('3/3/2026');
    expect(text()).toContain('Mar 3, 2026');
  });

  it('leaves the clock of the browser where the site has no zone', async () => {
    answer({ [`/devices/${ID}`]: device, '/custom-fields': fields });
    render(<DeviceInfoTab deviceId={ID} />);
    await screen.findByText('Bought');
    const own = formatDateTime(AT, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    await waitFor(() => expect(text().split(own)).toHaveLength(8));
    expect(count(/2:29/)).toBe(0);
  });
});

describe('the other parts that only the page of a device has', () => {
  it('the result of the time settings', async () => {
    inZone(<TimeSyncEnforcement report={{ ntp: { resultId: 'r1', fingerprint: 'f', at: AT, outcome: 'ok', reason: 'applied', before: {}, after: {} }, timezone: null } as never} />);
    await onlySiteClock(1);
  });

  it('the history of updates and its details', async () => {
    answer({ [`/devices/${ID}/patches/history`]: { history: [{ id: 'c1', type: 'install_patches', status: 'completed', createdAt: AT, completedAt: AT, result: { installedCount: 1 } }], total: 1 } });
    inZone(<PatchInstallHistory deviceId={ID} />);
    const open = await screen.findAllByRole('button', { name: 'Install' });
    // In the row, and in the name of the row for a screen reader.
    await onlySiteClock(2);
    fireEvent.click(open[0]!);
    await screen.findByTestId('patch-history-drawer');
    await onlySiteClock(4);
  });

  it('the backup of another product', async () => {
    answer({ '/backup/providers/devices': { data: [{
      id: 'b1', provider: 'axcient', orgId: 'o1', vendorDeviceName: 'PC-1', computerName: 'pc-1', customerName: null, status: 'completed', health: 'healthy',
      lastSuccessAt: AT, lastSessionAt: AT, selectedBytes: 1, usedBytes: 1, errorsCount: 0, dataSources: ['files'], breezeDeviceId: ID, history28d: [],
      verifiedBootableAt: AT, verifiedBootable: true, verifiedBootableFailedChecks: null,
    }] } });
    inZone(<ExternalBackupCard deviceId={ID} />);
    await screen.findByTestId('external-backup-boot-check');
    await onlySiteClock(3);
  });

  it('the last sync of the local vault', async () => {
    answer({ '/backup/vault': { data: [{ id: 'v1', vaultPath: '/srv/vault', vaultType: 'local', lastSyncStatus: 'completed', lastSyncAt: AT }] } });
    inZone(<DeviceVaultStatus deviceId={ID} />);
    await onlySiteClock(1);
  });

  it('the tickets: both times of the title, and the day of an older one', async () => {
    answer({ '/tickets?': { data: [{
      id: 't1', internalNumber: 'T-1', subject: 'Printer', status: 'open', priority: 'normal', orgId: 'o1', assignedTo: null, assigneeName: null,
      slaBreachedAt: null, firstResponseAt: null, createdAt: AT, updatedAt: AT,
    }], pagination: { page: 1, limit: 50, total: 1 } } });
    inZone(<DeviceTicketsTab deviceId={ID} orgId="o1" />);
    expect(await screen.findByText('3/4/2026')).toBeInTheDocument();
    await onlySiteClock(2);
  });

  it('the earlier chats', async () => {
    answer({ '/endpoint-messages/conversations': { conversations: [{ id: 'c1', hasText: true, orgId: 'o1', deviceId: ID, status: 'closed', openedBy: null, createdAt: AT, lastActivityAt: AT, closedAt: AT }] } });
    inZone(<EarlierChats deviceId={ID} orgId="o1" />);
    await screen.findByTestId('chat-conversation-c1');
    await onlySiteClock(1);
  });

  it('the AI tasks', async () => {
    answer({ '/ai/operator/tasks': { data: [{ id: 'a1', objective: 'Free space', state: 'running', updatedAt: AT }], nextCursor: null } });
    inZone(<OperatorTaskActivityFeed deviceId={ID} />);
    await onlySiteClock(1);
  });
});
