import { fireEvent, render, screen, within } from '@testing-library/react';
import '../../lib/i18n';
import type { ComponentProps } from 'react';
import { describe, it, expect, vi } from 'vitest';
import type { AlertAiVerdictSummaryDto } from '@breeze/shared';
import AlertListPage, { type Alert } from './AlertList';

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

type Props = ComponentProps<typeof AlertListPage>;
/** One page that holds all the alerts it is given. */
const AlertList = (props: Partial<Props> & Pick<Props, 'alerts'>) => (
  <AlertListPage total={props.alerts.length} page={1} onPageChange={vi.fn()} {...props} />
);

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

  it('a long name has two lines in the table and all of them on a phone', () => {
    const orgName = 'Association of Independent Municipal Waterworks, Northern Region';
    render(<AlertList alerts={[{ ...baseAlert, orgName }]} showOrgColumn />);
    const link = screen.getByRole('link', { name: orgName });
    expect(link).toHaveClass('[&>span]:whitespace-normal', 'sm:[&>span]:line-clamp-2');
    expect(link.parentElement).toHaveAttribute('title', orgName);
    expect(link.parentElement).not.toHaveClass('truncate');
  });

  it('writes the number of all alerts with its groups', () => {
    render(<AlertList alerts={[baseAlert]} total={3000} />);
    expect(screen.getByTestId('alert-list-count')).toHaveTextContent('1 of 3,000');
  });

  it('renders an em-dash for an alert with no org name in fleet view', () => {
    render(<AlertList alerts={[{ ...baseAlert, orgName: null }]} showOrgColumn />);
    expect(screen.getAllByText('—')).toHaveLength(1);
  });

  it('spans the empty-state row across the extra column when the org column is shown', () => {
    const { container } = render(<AlertList alerts={[]} showOrgColumn />);
    const emptyCell = container.querySelector('td[colspan]');
    expect(emptyCell?.getAttribute('colspan')).toBe('8');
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
    const judged = { ...baseAlert, id: 'a-2', aiVerdict: baseVerdict };
    render(<AlertList alerts={[baseAlert, judged]} />);
    const row = within(screen.getByTestId('alert-row-a-1'));
    expect(row.queryByTestId('alert-verdict-badge')).toBeNull();
    expect(row.getByText('—')).toBeTruthy();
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
  it('renders a workload chip and no device link', () => {
    const { container } = render(<AlertList alerts={[{ ...baseAlert, deviceId: null, deviceName: '', ownerKind: 'backup_workload', subjectName: 'Microsoft 365 mail backup · Example organization' }]} />);
    expect(screen.getByTestId('alert-subject-chip')).toHaveAttribute('href', '/backup#overview&health.source=provider');
    expect(container.querySelector('a[href*="/devices/"]')).toBeNull();
  });

  it('does not link a topology origin device', () => {
    const { container } = render(<AlertList alerts={[{ ...baseAlert, ownerKind: 'topology_site', topologySiteId: 'site-1', subjectName: 'Branch' }]} />);
    expect(screen.getByTestId('alert-subject-chip')).toHaveAttribute('href', '/discovery#topology/site/site-1');
    expect(container.querySelector('a[href*="/devices/"]')).toBeNull();
  });
});

describe('AlertList on a narrow screen', () => {
  it('has a column for AI verdicts only when a row has one', () => {
    render(<AlertList alerts={[baseAlert]} />);
    expect(screen.queryByRole('columnheader', { name: 'AI verdict' })).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Triggered' })).toBeInTheDocument();
  });

  it('draws a row as a card below sm, with its status and actions in it, and keeps the actions in sight above', () => {
    render(<AlertList alerts={[baseAlert]} />);
    const row = screen.getByTestId('alert-row-a-1');
    expect(row).toHaveClass('max-sm:flex', 'max-sm:flex-wrap');
    const actions = screen.getByTestId('alert-menu-a-1').closest('td')!;
    expect(actions).toHaveClass('max-sm:w-full', 'sm:sticky', 'sm:right-0');
  });

  it('the bulk menu closes with Escape and gives the focus back', async () => {
    const onBulkAction = vi.fn();
    render(<AlertList alerts={[baseAlert]} onBulkAction={onBulkAction} />);
    fireEvent.click(screen.getAllByRole('checkbox')[1]!);
    const trigger = screen.getByRole('button', { name: /bulk actions/i });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Resolve' }), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
    expect(onBulkAction).not.toHaveBeenCalled();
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

  it('reports the alerts on this page and all that match separately', () => {
    render(<AlertList alerts={[baseAlert]} total={26} page={2} />);
    const count = screen.getByTestId('alert-list-count');
    expect(count).toHaveAttribute('data-filtered', '1');
    expect(count).toHaveAttribute('data-total', '26');
    expect(screen.getByText('26–26 of 26')).toBeInTheDocument();
  });

  it('says nothing about a filter whose rows have not come yet', () => {
    const { rerender } = render(<AlertList alerts={[]} total={60} rowsCurrent={false} onClearFilters={vi.fn()} />);
    expect(screen.queryByTestId('alert-list-count')).toBeNull();
    expect(screen.queryByText('No alerts match your filters.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Next page' })).toHaveAttribute('aria-disabled', 'true');
    const live = screen.getByTestId('alert-list-live');
    expect(live).toBeEmptyDOMElement();
    rerender(<AlertList alerts={[]} total={0} onClearFilters={vi.fn()} />);
    expect(screen.getByText('No alerts match your filters.')).toBeInTheDocument();
    // The same region, so the change is read out.
    expect(screen.getByTestId('alert-list-live')).toBe(live);
    expect(live).toHaveTextContent('No alerts match');
  });

  it('Clear filters is offered only while something narrows the list', () => {
    const onClearFilters = vi.fn();
    const { rerender } = render(<AlertList alerts={[]} onClearFilters={onClearFilters} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(onClearFilters).toHaveBeenCalledOnce();
    rerender(<AlertList alerts={[]} />);
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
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

it('gives room from the title to the votes, more where the organization has a column too', () => {
  const judged = [{ ...baseAlert, aiVerdict: baseVerdict }];
  const title = () => screen.getByRole('link', { name: 'CPU high' }).closest('td');
  const view = render(<AlertList alerts={[baseAlert]} />);
  expect(title()).toHaveClass('max-w-[280px]');
  view.rerender(<AlertList alerts={judged} />);
  expect(title()).toHaveClass('max-w-[240px]');
  view.rerender(<AlertList alerts={judged} showOrgColumn />);
  expect(title()).toHaveClass('max-w-[200px]');
});

it('puts the AI verdict before the status, so that its votes are not under the fixed actions', () => {
  render(<AlertList alerts={[{ ...baseAlert, aiVerdict: baseVerdict }]} />);
  const names = screen.getAllByRole('columnheader').map((header) => header.textContent);
  expect(names.indexOf('AI Verdict')).toBe(names.indexOf('Severity') + 1);
  expect(names.indexOf('Status')).toBe(names.indexOf('AI Verdict') + 1);
  const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell');
  expect(cells[names.indexOf('AI Verdict')]).toContainElement(screen.getByTestId('alert-verdict-badge'));
  expect(cells[names.indexOf('Status')]).toHaveTextContent('Active');
});
