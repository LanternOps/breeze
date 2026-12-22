import { fireEvent, render, screen } from '@testing-library/react';
import '../../lib/i18n';
import { describe, it, expect, vi } from 'vitest';
import type { AlertAiVerdictSummaryDto } from '@breeze/shared';
import AlertList, { type Alert } from './AlertList';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const baseAlert: Alert = {
  id: 'a-1',
  title: 'CPU high',
  message: 'CPU over 90%',
  severity: 'critical',
  status: 'active',
  deviceId: 'd-1',
  deviceName: 'web-01',
  triggeredAt: '2026-07-17T00:00:00Z',
  orgId: 'org-1',
  orgName: 'Acme Corp',
};

const baseVerdict: AlertAiVerdictSummaryDto = {
  id: 'verdict-1',
  classification: 'actionable',
  confidence: 0.72,
  rationale: 'Disk usage climbing steadily with no self-heal.',
  patternKind: null,
  feedback: null,
  feedbackBy: null,
  suggestedIntentId: null,
  createdAt: '2026-08-28T00:00:00Z',
};

describe('AlertList filter selects accessible name (#7156)', () => {
  it('gives the status/severity/date-range filter selects a real accessible name once expanded', () => {
    render(<AlertList alerts={[baseAlert]} />);
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));

    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Severity' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Date range' })).toBeInTheDocument();
  });
});

describe('AlertList — Organization column follows fleet view', () => {
  it('hides the Organization column in single-org scope', () => {
    render(<AlertList alerts={[baseAlert]} showOrgColumn={false} />);
    expect(screen.queryByRole('columnheader', { name: 'Organization' })).toBeNull();
    // The org name is not rendered as a cell when the column is off.
    expect(screen.queryByText('Acme Corp')).toBeNull();
  });

  it('shows the Organization column and each alert’s org in fleet view', () => {
    render(<AlertList alerts={[baseAlert]} showOrgColumn />);
    expect(screen.getByRole('columnheader', { name: 'Organization' })).toBeTruthy();
    expect(screen.getByText('Acme Corp')).toBeTruthy();
  });

  it('renders an em-dash for an alert with no org name in fleet view', () => {
    render(<AlertList alerts={[{ ...baseAlert, orgName: null }]} showOrgColumn />);
    // Two em-dashes: org name is null AND this alert carries no aiVerdict.
    expect(screen.getAllByText('—')).toHaveLength(2);
  });

  it('spans the empty-state row across the extra column when the org column is shown', () => {
    const { container } = render(<AlertList alerts={[]} showOrgColumn />);
    const emptyCell = container.querySelector('td[colspan]');
    expect(emptyCell?.getAttribute('colspan')).toBe('9');
  });
});

describe('AlertList — org link (ui-flow W03)', () => {
  it('links the org cell to the org record and keeps row selection separate', () => {
    const onSelect = vi.fn();
    render(<AlertList alerts={[baseAlert]} showOrgColumn onSelect={onSelect} />);
    const link = screen.getByTestId('org-record-link');
    expect(link).toHaveAttribute('href', '/organizations/org-1');
    fireEvent.click(link);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('prints the org as text when the alert has no orgId', () => {
    render(<AlertList alerts={[{ ...baseAlert, orgId: null }]} showOrgColumn />);
    expect(screen.queryByTestId('org-record-link')).toBeNull();
    expect(screen.getByText('Acme Corp')).toBeInTheDocument();
  });
});

describe('AlertList — AI verdict column', () => {
  it('renders the verdict badge when the alert carries an aiVerdict', () => {
    render(<AlertList alerts={[{ ...baseAlert, aiVerdict: baseVerdict }]} />);
    expect(screen.getByTestId('alert-verdict-badge')).toBeTruthy();
  });

  it('renders an em-dash when the alert has no aiVerdict', () => {
    render(<AlertList alerts={[baseAlert]} />);
    expect(screen.queryByTestId('alert-verdict-badge')).toBeNull();
    expect(screen.getByText('—')).toBeTruthy();
  });
});

describe('AlertList — hide AI-flagged noise toggle', () => {
  it('calls onHideAiNoiseChange(true) when the toggle is checked', () => {
    const onHideAiNoiseChange = vi.fn();
    render(
      <AlertList alerts={[baseAlert]} hideAiNoise={false} onHideAiNoiseChange={onHideAiNoiseChange} />
    );
    // The toggle lives in the collapsible filter panel.
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByTestId('alert-hide-ai-noise-toggle'));
    expect(onHideAiNoiseChange).toHaveBeenCalledWith(true);
  });

  it('reflects a checked hideAiNoise prop', () => {
    render(<AlertList alerts={[baseAlert]} hideAiNoise onHideAiNoiseChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    expect(screen.getByTestId('alert-hide-ai-noise-toggle')).toBeChecked();
  });

  it('counts as an active filter — shows "Clear all" even with no other filter set', () => {
    render(<AlertList alerts={[baseAlert]} hideAiNoise onHideAiNoiseChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    expect(screen.getByText('Clear all')).toBeTruthy();
  });

  it('"Clear all" also turns hideAiNoise off', () => {
    const onHideAiNoiseChange = vi.fn();
    render(
      <AlertList alerts={[baseAlert]} hideAiNoise onHideAiNoiseChange={onHideAiNoiseChange} />
    );
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    fireEvent.click(screen.getByText('Clear all'));
    expect(onHideAiNoiseChange).toHaveBeenCalledWith(false);
  });
});


describe('AlertList blocked scope (RMM-QA-153)', () => {
  it.each(['acknowledge', 'resolve', 'suppress', 'dismiss'])('drops selection before %s can dispatch from a blocked scope', action => {
    const onBulkAction = vi.fn();
    const { rerender } = render(<AlertList alerts={[baseAlert]} onBulkAction={onBulkAction} />);
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: /bulk actions/i }));
    rerender(<AlertList alerts={[baseAlert]} onBulkAction={onBulkAction} actionsBlocked />);
    expect(screen.getAllByRole('checkbox').every(input => (input as HTMLInputElement).disabled)).toBe(true);
    expect(screen.queryByRole('menuitem', { name: new RegExp(action, 'i') })).toBeNull();
    expect(onBulkAction).not.toHaveBeenCalled();
  });
});

// #7215: write actions are now gated on the caller's permissions. These suites
// exercise the actions themselves, so grant everything; the role-aware
// behaviour is covered in the *.permissions.test.tsx suites.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));


describe('AlertList org subjects', () => {
  it('renders a workload chip and omits its device filter', () => {
    const { container } = render(<AlertList alerts={[{ ...baseAlert, deviceId: null, deviceName: '', ownerKind: 'backup_workload', subjectName: 'Microsoft 365 mail backup · Example organization' }]} />);
    expect(screen.getByTestId('alert-subject-chip')).toHaveAttribute('href', '/backup');
    expect(container.querySelector('a[href*="/devices/"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    expect(screen.queryByRole('combobox', { name: 'Device' })).toBeNull();
  });

  it('does not expose a topology origin device as a device filter', () => {
    const { container } = render(<AlertList alerts={[{ ...baseAlert, ownerKind: 'topology_site', topologySiteId: 'site-1', subjectName: 'Branch' }]} />);
    expect(screen.getByTestId('alert-subject-chip')).toHaveAttribute('href', '/discovery#topology/site/site-1');
    expect(container.querySelector('a[href*="/devices/"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /filters/i }));
    expect(screen.queryByRole('combobox', { name: 'Device' })).toBeNull();
  });

  it('searches subjectName for a workload alert', () => {
    render(<AlertList alerts={[{ ...baseAlert, deviceId: null, deviceName: '', ownerKind: 'backup_workload', subjectName: 'Microsoft 365 mail backup · Example organization' }]} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Microsoft 365' } });
    expect(screen.getByText(baseAlert.title)).toBeInTheDocument();
  });
});

describe('AlertList e2e hooks (#10040)', () => {
  it('exposes the count and per-alert rows', () => {
    render(<AlertList alerts={[baseAlert, { ...baseAlert, id: 'a-2' }]} />);
    const count = screen.getByTestId('alert-list-count');
    expect(count).toHaveAttribute('data-filtered', '2');
    expect(count).toHaveAttribute('data-total', '2');
    expect(screen.getByTestId('alert-row-a-1')).toBeInTheDocument();
    expect(screen.getByTestId('alert-row-a-2')).toBeInTheDocument();
  });

  it('reports filtered vs total separately when a filter is active', () => {
    render(
      <AlertList
        alerts={[baseAlert, { ...baseAlert, id: 'a-2', severity: 'low' }]}
        initialSeverity={['critical']}
      />,
    );
    const count = screen.getByTestId('alert-list-count');
    expect(count).toHaveAttribute('data-filtered', '1');
    expect(count).toHaveAttribute('data-total', '2');
    expect(screen.queryByTestId('alert-row-a-2')).toBeNull();
  });
});

describe('AlertList device cell (#14760)', () => {
  it('shows the hostname under a display name, and once when it is the name', () => {
    render(<AlertList alerts={[
      { ...baseAlert, deviceName: 'Front desk', deviceHostname: 'web-01' },
      { ...baseAlert, id: 'a-2', deviceId: 'd-2', deviceName: 'web-02', deviceHostname: 'web-02' },
    ]} />);
    expect(screen.getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/d-1');
    expect(screen.getByText('web-01')).toHaveAttribute('title', 'web-01');
    expect(screen.getAllByText('web-02')).toHaveLength(1);
  });
});
