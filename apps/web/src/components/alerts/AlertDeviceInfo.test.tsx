import { render, screen } from '@testing-library/react';
import '../../lib/i18n';
import { beforeEach, describe, it, expect, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));

import AlertDeviceInfo from './AlertDeviceInfo';

beforeEach(() => fetchWithAuth.mockReset());

// #5678 — the device/rule/monitor field block shared by AlertDetails (the
// slide-over) and AlertDetailPage (the full page). Both hosts previously
// re-implemented this block by hand; AlertDetailPage drifted and never
// rendered the monitor_id link added for #5287.
describe('AlertDeviceInfo', () => {
  it('renders the device link', () => {
    render(<AlertDeviceInfo deviceId="d-1" deviceName="web-01" />);

    const link = screen.getByRole('link', { name: /web-01/ });
    expect(link).toHaveAttribute('href', '/devices/d-1');
  });

  // A rule has no page of its own, so the link opens the list that holds it, and is named after that list.
  it.each([
    ['one that needs conversion', {}, 'Legacy alert rules', '/alerts/monitors#needs-conversion'],
    ['a built-in one', { systemManaged: true }, 'Built-in alerts', '/alerts/monitors'],
    ['one that became a monitor', { convertedToMonitorId: 'm-1' }, 'Open monitor', '/alerts/monitors/m-1'],
    ['one that a monitor writes', { managedByMonitorId: 'm-2' }, 'Open monitor', '/alerts/monitors/m-2'],
  ])('the rule, %s, is named beside a link to where it is', async (_name, rule, text, href) => {
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'r-1', ...rule }) });
    render(<AlertDeviceInfo deviceId="d-1" deviceName="web-01" ruleId="r-1" ruleName="High CPU" />);

    expect(screen.getByText('High CPU')).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: text })).toHaveAttribute('href', href);
    expect(fetchWithAuth.mock.calls.map(([url]) => url)).toEqual(['/alerts/rules/r-1']);
  });

  it('a rule that cannot be read leaves its name and the way to the monitors', async () => {
    fetchWithAuth.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
    render(<AlertDeviceInfo deviceId="d-1" deviceName="web-01" ruleId="r-1" ruleName="High CPU" />);

    expect(await screen.findByRole('link', { name: 'Monitors' })).toHaveAttribute('href', '/alerts/monitors');
    expect(screen.getByText('High CPU')).toBeInTheDocument();
  });

  it('reads no rule where the monitor stands for it', () => {
    render(<AlertDeviceInfo deviceId="d-1" deviceName="web-01" ruleId="r-1" ruleName="High CPU" monitorId="m-1" />);
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('omits the alert rule row when no rule name is set', () => {
    render(<AlertDeviceInfo deviceId="d-1" deviceName="web-01" ruleId="r-1" />);

    expect(screen.queryByText('Alert Rule')).toBeNull();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('renders a Monitor row linking to the monitor when monitorId is set', () => {
    render(<AlertDeviceInfo deviceId="d-1" deviceName="web-01" monitorId="monitor-1" />);

    const row = screen.getByTestId('alert-details-monitor');
    const link = row.querySelector('a');
    expect(link).toHaveAttribute('href', '/alerts/monitors/monitor-1');
  });

  it('omits the Monitor row when monitorId is null', () => {
    render(<AlertDeviceInfo deviceId="d-1" deviceName="web-01" monitorId={null} />);

    expect(screen.queryByTestId('alert-details-monitor')).toBeNull();
  });

  it('omits the Monitor row when monitorId is absent entirely', () => {
    render(<AlertDeviceInfo deviceId="d-1" deviceName="web-01" />);

    expect(screen.queryByTestId('alert-details-monitor')).toBeNull();
  });
});


describe('AlertDeviceInfo org subjects', () => {
  it('renders a workload subject without a null device link', () => {
    const { container } = render(<AlertDeviceInfo deviceId={null} deviceName="" ownerKind="backup_workload" subjectName="Microsoft 365 mail backup · Example organization" />);
    expect(screen.getByTestId('alert-subject-chip')).toHaveAttribute('href', '/backup');
    expect(container.querySelector('a[href*="/devices/"]')).toBeNull();
  });

  it('links topology ownership to the site even when an origin device remains', () => {
    const { container } = render(<AlertDeviceInfo deviceId="origin-1" deviceName="Origin" ownerKind="topology_site" topologySiteId="site-1" subjectName="Branch" />);
    expect(screen.getByTestId('alert-subject-chip')).toHaveAttribute('href', '/discovery#topology/site/site-1');
    expect(container.querySelector('a[href*="/devices/"]')).toBeNull();
  });
});
