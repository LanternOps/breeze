import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import DeviceComplianceTab from './DeviceComplianceTab';
import DeviceEventLogViewer from './DeviceEventLogViewer';
import DeviceFilesystemTab from './DeviceFilesystemTab';
import DeviceLogsTab from './DeviceLogsTab';
import TpmKeyPanel from './TpmKeyPanel';
import TopologyEntry from '../topology/TopologyEntry';
import { SITE } from '../topology/topologyFixtures';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../topology/TopologyExplorer', () => ({ default: () => null }));
vi.mock('../../lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => false }) }));
vi.mock('../../lib/reattachCapability', () => ({ useCanReattachDevice: () => false }));

const request = vi.mocked(fetchWithAuth);
const answer = (status: number, body: unknown): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;

/** Every part of the record that reads for itself, the part of its request that names the read, and its error. */
const PARTS: [string, ReactElement, string, string][] = [
  ['the disk snapshot', <DeviceFilesystemTab deviceId="dev-1" osType="windows" />, '/filesystem?path=', 'filesystem-snapshot-error'],
  ['the volumes', <DeviceFilesystemTab deviceId="dev-1" osType="windows" />, '/filesystem/volumes', 'volume-picker-error'],
  ['compliance', <DeviceComplianceTab deviceId="dev-1" />, '/policies/compliance/device/dev-1', 'device-compliance-error'],
  ['activities', <DeviceEventLogViewer deviceId="dev-1" />, '/devices/dev-1/events', 'device-activities-error'],
  ['the event log', <DeviceLogsTab deviceId="dev-1" />, '/devices/dev-1/eventlogs', 'device-logs-error'],
  ['the TPM keys', <TpmKeyPanel deviceId="dev-1" />, '/tpm-baseline', 'tpm-key-load-error'],
  ['topology', <TopologyEntry siteId={SITE} deviceId="dev-1" />, '/topology/', 'topology-load-error'],
];

function fail(part: string, status: number, body: unknown) {
  request.mockImplementation(async (url) => (String(url).includes(part) ? answer(status, body) : answer(200, { data: [] })));
}
const asked = (part: string) => request.mock.calls.filter(([url]) => String(url).includes(part)).length;

describe('a read of the device record that failed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it.each(PARTS)('%s: says what failed and reads again with Retry', async (_name, element, part, testId) => {
    fail(part, 500, { error: 'server says no' });
    render(element);
    const alert = await screen.findByTestId(testId);
    expect(alert).toHaveAttribute('role', 'alert');
    // The title names what failed; the server's text stands below it.
    expect(alert.querySelector('[data-state-title]')?.textContent).not.toBe('server says no');
    expect(alert).toHaveTextContent('server says no');
    const before = asked(part);
    await userEvent.click(screen.getByTestId(`${testId}-retry`));
    await waitFor(() => expect(asked(part)).toBeGreaterThan(before));
  });

  it.each(PARTS)('%s: a refusal offers no Retry', async (_name, element, part, testId) => {
    fail(part, 403, { error: 'Access denied' });
    render(element);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(screen.queryByTestId(`${testId}-retry`)).toBeNull();
  });

  it('Disk Cleanup does not claim that the volume has no snapshot', async () => {
    fail('/filesystem?path=', 500, { error: 'boom' });
    render(<DeviceFilesystemTab deviceId="dev-1" osType="windows" />);
    await screen.findByTestId('filesystem-snapshot-error');
    expect(screen.queryByTestId('filesystem-empty-state')).toBeNull();
  });

  it('Disk Cleanup keeps the empty state for a volume that was never scanned', async () => {
    request.mockImplementation(async (url) => answer(200, { data: String(url).includes('?path=') ? null : [] }));
    render(<DeviceFilesystemTab deviceId="dev-1" osType="windows" />);
    expect(await screen.findByTestId('filesystem-empty-state')).toBeInTheDocument();
  });
});
