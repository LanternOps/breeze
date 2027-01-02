// Recent activity says whose an entry is, only while all organizations are in view.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import RecentActivity from './RecentActivity';
import { useOrgStore } from '../../stores/orgStore';
import { fetchWithAuth } from '../../stores/auth';
import { useDashboardQuery } from '../../hooks/useDashboardQuery';
import type { AuditLogEntry } from './types';

const session = vi.hoisted(() => ({ mayOpen: true }));
vi.mock('../../hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: session.mayOpen, site: true }) }));

vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

const ACME = '11111111-1111-4111-8111-111111111111';
const GONE = '33333333-3333-4333-8333-333333333333';
const entry = (name: string, orgId?: string | null, scope?: 'partner' | 'platform'): AuditLogEntry => ({
  id: name, orgId, scope, action: 'script.update', timestamp: new Date().toISOString(), resource: { type: 'script', name },
});

function show(...entries: AuditLogEntry[]) {
  render(
    <RecentActivity
      onRetry={() => {}}
      activity={{ data: entries, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false }}
    />,
  );
}
const table = () => within(screen.getByTestId('responsive-table-desktop'));
/** The cell of the target. */
const target = (name: string) => table().getByText(name).closest('td')!;

beforeEach(() => {
  session.mayOpen = true;
  useOrgStore.setState({
    allOrgs: true, currentOrgId: null, organizationsLoaded: true, organizations: [{ id: ACME, name: 'Acme Dental' }] as never,
  });
});

describe('RecentActivity: another organization is chosen', () => {
  const answers: Array<(body: unknown, status?: number) => Promise<void>> = [];
  const onRetry = vi.fn();
  function Card({ tick = 0 }: { tick?: number }) {
    return <RecentActivity onRetry={onRetry} activity={useDashboardQuery('/audit-logs/logs', tick, (json) => (json as { data: AuditLogEntry[] }).data)} />;
  }
  beforeEach(() => {
    answers.length = 0;
    onRetry.mockReset();
    vi.mocked(fetchWithAuth).mockReset().mockImplementation(() => new Promise((resolve) => {
      answers.push(async (body, status = 200) => act(async () => { resolve(new Response(JSON.stringify(body), { status })); }));
    }));
  });
  const choose = () => act(async () => useOrgStore.setState({ allOrgs: false, currentOrgId: ACME }));

  it('shows that it is loading, then the failure with Retry, and no row of the former choice', async () => {
    const { container } = render(<Card />);
    await answers[0]!({ data: [entry('Of the former choice', GONE)] });
    expect(table().getByText('Of the former choice')).toBeInTheDocument();
    await choose();
    expect(screen.queryByText('Of the former choice')).toBeNull();
    expect(container.querySelector('.skeleton')).not.toBeNull();
    await answers[1]!({ error: 'no' }, 500);
    expect(screen.queryByText('Of the former choice')).toBeNull();
    expect(container.querySelector('.skeleton')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('shows that it is loading also when the read before the change had failed', async () => {
    const { container, rerender } = render(<Card />);
    await answers[0]!({ data: [entry('Of the former choice', GONE)] });
    rerender(<Card tick={1} />);
    await waitFor(() => expect(answers).toHaveLength(2));
    await answers[1]!({ error: 'no' }, 500);
    await choose();
    expect(container.querySelector('.skeleton')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    await answers[2]!({ data: [entry('Of this choice', ACME)] });
    expect(table().getByText('Of this choice')).toBeInTheDocument();
  });

  it('keeps the rows of this choice when reading them again fails', async () => {
    const { rerender } = render(<Card />);
    await answers[0]!({ data: [entry('Of this choice', ACME)] });
    rerender(<Card tick={1} />);
    await waitFor(() => expect(answers).toHaveLength(2));
    await answers[1]!({ error: 'no' }, 500);
    expect(table().getByText('Of this choice')).toBeInTheDocument();
  });
});

describe('RecentActivity: whose an entry is', () => {
  it('has the organization below the target, as a link to its record', () => {
    show(entry('Disk cleanup', ACME));
    expect(target('Disk cleanup')).toHaveTextContent('Disk cleanupAcme Dental');
    expect(within(target('Disk cleanup')).getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', `/organizations/${ACME}`);
  });

  it('shows it as text to a person who may not open organizations', () => {
    session.mayOpen = false;
    show(entry('Disk cleanup', ACME));
    expect(target('Disk cleanup')).toHaveTextContent('Acme Dental');
    expect(screen.queryByRole('link', { name: 'Acme Dental' })).toBeNull();
  });

  it('calls an entry of the whole partner partner-wide', () => {
    show(entry('Disk cleanup', null));
    expect(target('Disk cleanup')).toHaveTextContent('Disk cleanupPartner-wide');
  });

  it('calls an entry that belongs to no partner the platform\'s', () => {
    show(entry('Disk cleanup', null, 'platform'), entry('Of the partner', null, 'partner'));
    expect(target('Disk cleanup')).toHaveTextContent('Disk cleanupPlatform');
    expect(target('Of the partner')).toHaveTextContent('Of the partnerPartner-wide');
  });

  it('adds no line for an organization it does not know, or an entry that does not say', () => {
    show(entry('of a deleted one', GONE), entry('unsaid'));
    expect(target('of a deleted one').textContent).toBe('of a deleted one');
    expect(target('unsaid').textContent).toBe('unsaid');
  });

  it('adds nothing with one organization chosen', () => {
    useOrgStore.setState({ allOrgs: false, currentOrgId: ACME });
    show(entry('Disk cleanup', ACME), entry('Of the partner', null));
    expect(target('Disk cleanup').textContent).toBe('Disk cleanup');
    expect(target('Of the partner').textContent).toBe('Of the partner');
  });
});
