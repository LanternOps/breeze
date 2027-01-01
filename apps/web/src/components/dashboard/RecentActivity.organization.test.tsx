// Recent activity says whose an entry is, only while all organizations are in view.
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import RecentActivity from './RecentActivity';
import { useOrgStore } from '../../stores/orgStore';
import type { AuditLogEntry } from './types';

const session = vi.hoisted(() => ({ mayOpen: true }));
vi.mock('../../hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: session.mayOpen, site: true }) }));

const ACME = '11111111-1111-4111-8111-111111111111';
const GONE = '33333333-3333-4333-8333-333333333333';
const entry = (name: string, orgId?: string | null): AuditLogEntry => ({
  id: name, orgId, action: 'script.update', timestamp: new Date().toISOString(), resource: { type: 'script', name },
});

function show(...entries: AuditLogEntry[]) {
  render(
    <RecentActivity
      onRetry={() => {}}
      activity={{ data: entries, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false }}
    />,
  );
}
/** The cell of the target. */
const target = (name: string) => screen.getByText(name).closest('td')!;

beforeEach(() => {
  session.mayOpen = true;
  useOrgStore.setState({
    allOrgs: true, currentOrgId: null, organizationsLoaded: true, organizations: [{ id: ACME, name: 'Acme Dental' }] as never,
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
