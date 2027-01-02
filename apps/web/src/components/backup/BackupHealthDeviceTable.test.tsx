import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { BackupHealthRow } from '@breeze/shared';

import { formatDateTime } from '@/lib/dateTimeFormat';
import { useOrgStore } from '../../stores/orgStore';
import BackupHealthDeviceTable from './BackupHealthDeviceTable';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/backup');
  useOrgStore.setState({ currentOrgId: null });
});

/** The list draws a table and, for phones, cards: the tests read the table. */
const table = () => within(screen.getByTestId('backup-health-table'));

function makeRow(overrides: Partial<BackupHealthRow> = {}): BackupHealthRow {
  return {
    key: 'breeze:dev-1',
    source: 'breeze',
    providerKey: null,
    providerLabel: null,
    orgId: 'org-1',
    orgName: 'Acme',
    siteId: null,
    deviceId: 'dev-1',
    name: 'DESKTOP-1',
    computerName: 'DESKTOP-1',
    osType: 'workstation',
    accountType: 'endpoint',
    status: 'completed',
    health: 'healthy',
    recency: 'under_24h',
    covered: true,
    stale: false,
    lastSuccessAt: '2026-09-20T00:00:00.000Z',
    lastSessionAt: '2026-09-20T00:00:00.000Z',
    selectedBytes: 1024,
    usedBytes: 512,
    errorsCount: 0,
    dataSources: ['files'],
    history28d: [],
    agentOnline: true,
    verifiedBootableAt: null,
    verifiedBootable: null,
    verifiedBootableFailedChecks: null,
    lastTestRestoreAt: null,
    lastTestRestoreStatus: null,
    ...overrides,
  };
}

describe('BackupHealthDeviceTable — Type column (sweep F3)', () => {
  it('translates the osType enum instead of printing the raw value', () => {
    render(<BackupHealthDeviceTable rows={[makeRow({ osType: 'workstation' })]} />);
    const row = screen.getByTestId('backup-health-table-row-breeze:dev-1');
    expect(row).toHaveTextContent('Workstation');
    expect(row).not.toHaveTextContent('workstation');
  });

  it('translates unknown osType too', () => {
    render(<BackupHealthDeviceTable rows={[makeRow({ key: 'breeze:dev-2', osType: 'unknown' })]} />);
    const row = screen.getByTestId('backup-health-table-row-breeze:dev-2');
    expect(row).toHaveTextContent('Unknown');
  });
});


describe('BackupHealthDeviceTable — overdue and missed days (#12025)', () => {
  it('shows a completed row with no recent success as "No recent backup", with the last success date', () => {
    render(<BackupHealthDeviceTable rows={[makeRow({
      key: 'provider:old', source: 'provider', status: 'completed', health: 'critical',
      recency: 'over_48h', covered: false, lastSuccessAt: '2026-03-23T02:00:00.000Z',
    })]} />);
    const cell = table().getByTestId('backup-health-status-provider:old');
    expect(cell).toHaveTextContent('No recent backup');
    expect(cell).not.toHaveTextContent('Completed');
    expect(cell).toHaveTextContent(formatDateTime('2026-03-23T02:00:00.000Z', { fallback: '--', month: 'short', day: 'numeric' }));
  });

  it('keeps a recent completed row as "Completed"', () => {
    render(<BackupHealthDeviceTable rows={[makeRow()]} />);
    expect(table().getByTestId('backup-health-status-breeze:dev-1')).toHaveTextContent('Completed');
  });

  it('labels a missed day in the bar in words, not as a raw enum', () => {
    render(<BackupHealthDeviceTable rows={[makeRow({
      history28d: [{ day: '2026-09-14', status: 'no_backups' }, { day: '2026-09-15', status: null }],
    })]} />);
    const bar = table().getByTestId('backup-health-history-breeze:dev-1');
    const [missed, unobserved] = Array.from(bar.children) as HTMLElement[];
    expect(missed!.title).toBe('2026-09-14 — No backups');
    expect(unobserved!.title).toBe('2026-09-15 — No observation');
    // A missed day is not drawn in the grey of "not observed".
    expect(missed!.className).not.toBe(unobserved!.className);
  });
});

describe('BackupHealthDeviceTable — first backup in progress (#13546)', () => {
  const firstRun = (overrides: Partial<BackupHealthRow> = {}) => makeRow({
    status: 'in_progress', health: 'warning', recency: 'never', covered: false,
    lastSuccessAt: null, errorsCount: 0, ...overrides,
  });

  it('says "First backup in progress" in the status cell and on the health dot', () => {
    render(<BackupHealthDeviceTable rows={[firstRun()]} />);
    expect(table().getByTestId('backup-health-status-breeze:dev-1')).toHaveTextContent('First backup in progress');
    expect(table().getByTestId('backup-health-dot-breeze:dev-1').title).toBe('First backup in progress');
  });

  it('keeps the plain labels for a run with faults, a run after an earlier success, and a critical run', () => {
    render(<BackupHealthDeviceTable rows={[
      firstRun({ key: 'breeze:faults', errorsCount: 2 }),
      firstRun({ key: 'breeze:later', recency: 'over_48h', health: 'critical', lastSuccessAt: '2026-09-01T00:00:00.000Z' }),
      firstRun({ key: 'provider:vendor', source: 'provider', health: 'critical' }),
    ]} />);
    for (const key of ['breeze:faults', 'breeze:later', 'provider:vendor']) {
      expect(table().getByTestId(`backup-health-status-${key}`)).toHaveTextContent('In process');
      expect(table().getByTestId(`backup-health-status-${key}`)).not.toHaveTextContent('First backup');
    }
    expect(table().getByTestId('backup-health-dot-breeze:faults').title).toBe('Needs attention');
    expect(table().getByTestId('backup-health-dot-provider:vendor').title).toBe('Critical');
  });
});

describe('BackupHealthDeviceTable SaaS workloads', () => {
  it.each([
    ['m365', 'cove', 'm365_mail', 'Microsoft 365 mail'],
    ['m365', 'dropsuite', 'm365_onedrive', 'OneDrive'],
    ['m365', 'dropsuite', 'm365_sharepoint', 'SharePoint'],
    ['m365', 'dropsuite', 'm365_teams', 'Teams'],
    ['gws', 'dropsuite', 'gws_mail', 'Google Workspace mail'],
    ['gws', 'dropsuite', 'gws_drive', 'Google Drive'],
    ['gws', 'dropsuite', 'gws_shared_drive', 'Google shared drives'],
  ] as const)('renders %s %s %s as a SaaS workload without a device link', (accountType, providerKey, source, label) => {
    render(<BackupHealthDeviceTable rows={[makeRow({
      key: 'provider:saas', source: 'provider', providerKey, accountType,
      deviceId: 'legacy-device-link', name: 'Vendor raw name', osType: 'unknown',
      dataSources: [source], computerName: null,
    })]} />);
    expect(table().getByTestId('backup-health-type-provider:saas')).toHaveTextContent('SaaS');
    expect(table().getByTestId('backup-health-data-sources-provider:saas')).toHaveTextContent(label);
    expect(table().getByTestId('backup-health-name-provider:saas')).toHaveTextContent(`${label} backup`);
    expect(table().queryByTestId('backup-health-device-link-provider:saas')).toBeNull();
  });

  it('preserves navigation to linked endpoint devices', () => {
    render(<BackupHealthDeviceTable rows={[makeRow()]} />);
    expect(table().getByTestId('backup-health-device-link-breeze:dev-1')).toHaveAttribute('href', '/devices/dev-1');
  });
});

describe('BackupHealthDeviceTable — Verified bootable column', () => {
  it('renders the verified-bootable column: Passed for axcient true, n/a for Cove and Breeze rows', () => {
    render(<BackupHealthDeviceTable rows={[
      makeRow({ key: 'provider:axcient', source: 'provider', providerKey: 'axcient', providerLabel: 'Axcient x360Recover', verifiedBootable: true, verifiedBootableAt: '2026-11-05T03:12:00.000Z', verifiedBootableFailedChecks: [] }),
      makeRow({ key: 'provider:cove', source: 'provider', providerKey: 'cove', providerLabel: 'Cove Data Protection' }),
      makeRow({ key: 'breeze:dev-1' }),
    ]} />);
    expect(screen.getByRole('columnheader', { name: /Verified bootable/ })).toBeInTheDocument();
    expect(table().getByTestId('backup-health-verified-provider:axcient')).toHaveTextContent('Passed');
    expect(table().getByTestId('backup-health-verified-provider:cove')).toHaveTextContent('n/a');
    expect(table().getByTestId('backup-health-verified-breeze:dev-1')).toHaveTextContent('n/a');
  });

  it('separates a failed check from one that never ran', () => {
    render(<BackupHealthDeviceTable rows={[
      makeRow({ key: 'provider:bad', source: 'provider', providerKey: 'axcient', verifiedBootable: false, verifiedBootableFailedChecks: ['system_boot'] }),
      makeRow({ key: 'provider:new', source: 'provider', providerKey: 'axcient' }),
    ]} />);
    expect(table().getByTestId('backup-health-verified-provider:bad')).toHaveTextContent('Failed');
    expect(table().getByTestId('backup-health-verified-provider:new')).toHaveTextContent('Never run');
  });

  it('dates a passed or failed result so an old check cannot read as current', () => {
    const at = '2026-11-05T03:12:00.000Z';
    render(<BackupHealthDeviceTable rows={[
      makeRow({ key: 'provider:ok', source: 'provider', providerKey: 'axcient', verifiedBootable: true, verifiedBootableAt: at }),
      makeRow({ key: 'provider:new', source: 'provider', providerKey: 'axcient' }),
    ]} />);
    expect(table().getByTestId('backup-health-verified-provider:ok')).toHaveTextContent(
      formatDateTime(at, { fallback: '', month: 'short', day: 'numeric', year: 'numeric' }),
    );
    expect(table().getByTestId('backup-health-verified-provider:new').textContent).toBe('Never run');
  });
});

describe('BackupHealthDeviceTable — Last test restore column', () => {
  it('shows the status and date of the last test restore on a Breeze row', () => {
    const at = '2026-11-20T04:00:00.000Z';
    render(<BackupHealthDeviceTable rows={[
      makeRow({ key: 'breeze:ok', lastTestRestoreAt: at, lastTestRestoreStatus: 'passed' }),
      makeRow({ key: 'breeze:bad', lastTestRestoreAt: at, lastTestRestoreStatus: 'failed' }),
    ]} />);
    expect(screen.getByRole('columnheader', { name: /Last test restore/ })).toBeInTheDocument();
    const ok = table().getByTestId('backup-health-test-restore-breeze:ok');
    expect(ok).toHaveTextContent('Passed');
    expect(ok).toHaveTextContent(formatDateTime(at, { fallback: '', month: 'short', day: 'numeric', year: 'numeric' }));
    expect(table().getByTestId('backup-health-test-restore-breeze:bad')).toHaveTextContent('Failed');
  });

  it('shows "Never" for a Breeze device never test-restored and a dash for provider rows', () => {
    render(<BackupHealthDeviceTable rows={[
      makeRow({ key: 'breeze:new' }),
      makeRow({ key: 'provider:cove', source: 'provider', providerKey: 'cove', providerLabel: 'Cove Data Protection' }),
    ]} />);
    expect(table().getByTestId('backup-health-test-restore-breeze:new').textContent).toBe('Never');
    expect(table().getByTestId('backup-health-test-restore-provider:cove')).toHaveTextContent('\u2014');
  });

  it('treats a saved row that omits the fields as never tested', () => {
    const legacy = makeRow({ key: 'breeze:old' }) as Partial<BackupHealthRow>;
    delete legacy.lastTestRestoreAt;
    delete legacy.lastTestRestoreStatus;
    render(<BackupHealthDeviceTable rows={[legacy as BackupHealthRow]} />);
    expect(table().getByTestId('backup-health-test-restore-breeze:old').textContent).toBe('Never');
  });
});

describe('BackupHealthDeviceTable — later backup in parts', () => {
  it('says that a large backup is continuing next to the overdue status, without softening it', () => {
    const overdue = {status: 'completed' as const, health: 'warning' as const, recency: 'over_48h' as const,
      covered: false, lastSuccessAt: '2026-01-01T00:00:00.000Z'};
    const {rerender} = render(<BackupHealthDeviceTable rows={[makeRow({...overdue, largeBackupInParts: true})]} />);
    expect(table().getByTestId('backup-health-status-breeze:dev-1')).toHaveTextContent('No recent backup');
    expect(table().getByTestId('backup-health-parts-breeze:dev-1')).toHaveTextContent('Large backup in parts');
    expect(table().getByTestId('backup-health-dot-breeze:dev-1')).toHaveAttribute('title', 'Needs attention');
    rerender(<BackupHealthDeviceTable rows={[makeRow(overdue)]} />);
    expect(table().queryByTestId('backup-health-parts-breeze:dev-1')).toBeNull();
  });

  it('says that it stalled while a system image completes every night', () => {
    render(<BackupHealthDeviceTable rows={[makeRow({status: 'completed', health: 'critical', recency: 'under_24h',
      largeBackupInParts: true, largeBackupStalled: true})]} />);
    expect(table().getByTestId('backup-health-parts-breeze:dev-1')).toHaveTextContent('This backup stopped making progress in parts.');
    expect(table().getByTestId('backup-health-parts-breeze:dev-1')).not.toHaveTextContent('Large backup in parts');
    expect(table().getByTestId('backup-health-dot-breeze:dev-1')).toHaveAttribute('title', 'Critical');
  });
});

describe('BackupHealthDeviceTable — open seed series', () => {
  it.each([
    ['in_progress', 'warning', false, false, 'Needs attention'],
    ['failed', 'critical', true, false, 'Critical'],
    ['failed', 'warning', false, false, 'Needs attention'],
    ['in_progress', 'critical', true, false, 'Critical'],
    ['completed', 'critical', false, true, 'Critical'],
  ] as const)('labels an open series over the last %s job and preserves server severity', (status, health, stalled, overdue, title) => {
    const row = makeRow({
      status, health, lastSuccessAt: null, recency: 'never', covered: false,
      seed: {
        phase: 'seeding', hold: stalled ? 'stalled' : null, holdReason: stalled && status === 'in_progress' ? 'no_promotion_72h' : null,
        filesInventoried: null, bytesInventoried: null, inventoryComplete: false,
        filesCovered: 4, bytesCovered: 80, outstandingFiles: 0, unknownSubtrees: 0,
        liveRoots: 0, lastCheckpointAt: null, stalled, overdue,
      },
    });
    render(<BackupHealthDeviceTable rows={[row]} />);
    const statusCell = table().getByTestId('backup-health-status-breeze:dev-1');
    expect(statusCell).toHaveTextContent(/^Seeding/);
    if (stalled) expect(statusCell).toHaveTextContent('Seeding stalled.');
    if (row.seed?.holdReason) expect(statusCell).toHaveTextContent('72 hours');
    if (status === 'failed') expect(statusCell).toHaveTextContent('Last backup failed');
    if (!stalled && status !== 'failed') expect(statusCell).toHaveTextContent(/^Seeding$/);
    expect(table().getByTestId('backup-health-dot-breeze:dev-1')).toHaveAttribute('title', title);
  });
});

describe('BackupHealthDeviceTable on the shared list (F42)', () => {
  const names = () => table().getAllByTestId(/^backup-health-(device-link|name)-/).map((el) => el.textContent);
  const sortBy = (id: string) => fireEvent.click(screen.getByTestId(`backup-health-table-sort-${id}`));

  it('sorts by status with the worst first, and back', () => {
    render(<BackupHealthDeviceTable rows={[
      makeRow({ key: 'a', name: 'GOOD', health: 'healthy' }),
      makeRow({ key: 'b', name: 'BAD', status: 'failed', health: 'critical' }),
      makeRow({ key: 'c', name: 'WARN', status: 'completed_with_errors', health: 'warning' }),
    ]} />);
    sortBy('status');
    expect(names()).toEqual(['BAD', 'WARN', 'GOOD']);
    sortBy('status');
    expect(names()).toEqual(['GOOD', 'WARN', 'BAD']);
  });

  it('sorts sizes and dates by value and keeps a missing one last both ways', () => {
    render(<BackupHealthDeviceTable rows={[
      makeRow({ key: 'a', name: 'TWO-MB', usedBytes: 2_000_000, lastSuccessAt: '2026-09-01T00:00:00.000Z' }),
      makeRow({ key: 'b', name: 'NONE', usedBytes: null, lastSuccessAt: null }),
      makeRow({ key: 'c', name: 'NINE-KB', usedBytes: 9_000, lastSuccessAt: '2026-10-01T00:00:00.000Z' }),
    ]} />);
    sortBy('used');
    expect(names()).toEqual(['NINE-KB', 'TWO-MB', 'NONE']);
    sortBy('used');
    expect(names()).toEqual(['TWO-MB', 'NINE-KB', 'NONE']);
    sortBy('lastSuccess');
    expect(names()).toEqual(['TWO-MB', 'NINE-KB', 'NONE']);
  });

  it('links to the device and to its Backup tab, also for a provider row of a linked device', () => {
    render(<BackupHealthDeviceTable rows={[makeRow({ key: 'provider:x', source: 'provider', providerKey: 'cove', deviceId: 'dev-9', name: 'SRV09' })]} />);
    expect(table().getByRole('link', { name: 'SRV09' })).toHaveAttribute('href', '/devices/dev-9');
    const tab = table().getByRole('link', { name: 'Backup tab: SRV09' });
    expect(tab).toHaveTextContent('Backup tab');
    expect(tab).toHaveAttribute('href', '/devices/dev-9#backup');
  });

  it('offers no link for a backup without a Breeze device', () => {
    render(<BackupHealthDeviceTable rows={[makeRow({ key: 'provider:x', source: 'provider', deviceId: null })]} />);
    expect(table().queryByRole('link', { name: /Backup tab/ })).toBeNull();
    expect(table().queryByTestId('backup-health-device-link-provider:x')).toBeNull();
  });

  it('shows the computer name under the device only where it says something else', () => {
    render(<BackupHealthDeviceTable rows={[
      makeRow({ key: 'a', name: 'SRV01', computerName: 'srv01' }), makeRow({ key: 'b', name: 'Front desk', computerName: 'WS-77' }),
    ]} />);
    expect(table().queryByText('srv01')).toBeNull();
    expect(table().getByText('WS-77')).toHaveAttribute('title', 'Computer name: WS-77');
  });

  it('names the organization of each row only in the view of all organizations', () => {
    const { unmount } = render(<BackupHealthDeviceTable rows={[makeRow()]} />);
    expect(table().getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
    unmount();
    useOrgStore.setState({ currentOrgId: 'org-1' });
    render(<BackupHealthDeviceTable rows={[makeRow()]} />);
    expect(table().queryByText('Acme')).toBeNull();
  });

  it('keeps the list in the tab order when the first row has no link', () => {
    render(<BackupHealthDeviceTable rows={[
      makeRow({ key: 'provider:p1', source: 'provider', deviceId: null, name: 'A-MACHINE', computerName: 'A-MACHINE' }),
      makeRow({ name: 'B-MACHINE', computerName: 'B-MACHINE' }),
    ]} />);
    const name = table().getByTestId('backup-health-name-provider:p1');
    expect(name).toHaveProperty('tabIndex', 0);
    name.focus();
    expect(name).toHaveFocus();
    fireEvent.keyDown(name, { key: 'ArrowDown' });
    const link = table().getByTestId('backup-health-device-link-breeze:dev-1');
    expect(link).toHaveFocus();
    expect(link).toHaveProperty('tabIndex', 0);
    fireEvent.keyDown(link, { key: 'ArrowUp' });
    expect(name).toHaveFocus();
    // A phone card has no rows to move between: its name is no stop.
    expect(within(screen.getByTestId('backup-health-cards')).getByTestId('backup-health-name-provider:p1').tabIndex).toBe(-1);
  });

  it('offers no checkbox to a person who may not start a backup', () => {
    render(<BackupHealthDeviceTable rows={[makeRow()]} />);
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('writes its state under keys of its own beside those of the job list', () => {
    window.history.replaceState(null, '', '/backup#job=j1&sort=status.asc&size=25');
    render(<BackupHealthDeviceTable rows={[makeRow()]} />);
    sortBy('errors');
    expect(window.location.hash).toContain('health.sort=errors.asc');
    expect(window.location.hash).toContain('job=j1');
    expect(window.location.hash).toContain('sort=status.asc');
    expect(window.location.hash).toContain('size=25');
  });
});
