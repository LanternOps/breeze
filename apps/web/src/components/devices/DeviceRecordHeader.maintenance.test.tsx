import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useDeviceHeader } from './DeviceRecordHeader';
import { toRecordDevice } from './deviceRecordRead';
import type { Device } from './deviceTypes';

vi.mock('../backup/DeviceBackupActivityBadge', () => ({ default: () => null }));
vi.mock('./networkIsolation/IsolationBadge', () => ({ DeviceIsolationBadge: () => null }));

const NOW = new Date('2026-06-29T10:00:00.000Z');
const LATER = '2026-06-29T14:00:00.000Z';

/** The device as the record reads it, so a field its read drops is missing here too. */
const read = (over: Record<string, unknown>): Device => toRecordDevice({
  id: 'd1', hostname: 'edge-01', osType: 'windows', status: 'online', orgId: 'o1', siteId: 's1',
  lastSeenAt: '2026-06-29T09:59:30.000Z', ...over,
});

function Header({ device }: { device: Device }) {
  const spec = useDeviceHeader(device, { scopeMismatch: false, identityStrip: null, actions: null });
  return <div>{spec.heading?.edit}{spec.facts?.map((fact, i) => <div key={i}>{fact}</div>)}</div>;
}

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('maintenance in the record header', () => {
  it('shows maintenance beside Online, with its end and reason, after the device has reported again', () => {
    render(<Header device={read({ maintenanceUntil: LATER, maintenanceReason: 'Disk swap' })} />);
    expect(screen.getByTestId('device-status-pill')).toHaveTextContent('Online');
    expect(screen.getByTestId('device-maintenance-badge')).toHaveTextContent('Maintenance');
    const window = screen.getByTestId('device-maintenance-window');
    expect(window).toHaveTextContent(formatDateTime(LATER));
    expect(window).toHaveTextContent('Disk swap');
  });

  it.each([
    ['Online', '2026-06-29T09:59:30.000Z'],
    ['Offline', '2026-06-29T09:00:00.000Z'],
  ])('says %s before the first report, from when the device was last seen', (word, lastSeenAt) => {
    render(<Header device={read({ status: 'maintenance', lastSeenAt, maintenanceUntil: LATER, maintenanceReason: 'x' })} />);
    expect(screen.getByTestId('device-status-pill')).toHaveTextContent(word);
    expect(screen.getByTestId('device-maintenance-badge')).toBeInTheDocument();
  });

  it('shows the badge alone when the window carries no end', () => {
    render(<Header device={read({ status: 'maintenance' })} />);
    expect(screen.getByTestId('device-maintenance-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('device-maintenance-window')).toBeNull();
  });

  it('shows nothing once the window is over', () => {
    render(<Header device={read({ maintenanceUntil: '2026-06-29T09:00:00.000Z', maintenanceReason: 'x' })} />);
    expect(screen.queryByTestId('device-maintenance-badge')).toBeNull();
    expect(screen.queryByTestId('device-maintenance-window')).toBeNull();
  });

  it('takes maintenance away when the window ends while the page stays open', () => {
    vi.useFakeTimers({ now: NOW });
    render(<Header device={read({ maintenanceUntil: LATER, maintenanceReason: 'x' })} />);
    act(() => { vi.advanceTimersByTime(3 * 3_600_000); });
    expect(screen.getByTestId('device-maintenance-badge')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(3_600_000 + 1_000); });
    expect(screen.queryByTestId('device-maintenance-badge')).toBeNull();
    expect(screen.queryByTestId('device-maintenance-window')).toBeNull();
  });

  it.each(['decommissioned', 'quarantined'])('says only that the device is %s', (status) => {
    render(<Header device={read({ status, maintenanceUntil: LATER, maintenanceReason: 'x' })} />);
    expect(screen.queryByTestId('device-maintenance-badge')).toBeNull();
    expect(screen.queryByTestId('device-maintenance-window')).toBeNull();
  });
});
