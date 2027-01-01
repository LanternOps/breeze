// Whose an entry is: a column while all organizations are in view, and a line in the entry.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import AuditLogViewer from './AuditLogViewer';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const session = vi.hoisted(() => ({ scope: 'partner', refused: new Set<string>() }));
vi.mock('@/lib/authScope', () => {
  const claims = () => ({ scope: session.scope, orgId: null, partnerId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved', claims: claims() }) };
});
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !session.refused.has(`${r}:${a}`) }),
}));

const ACME = '11111111-1111-4111-8111-111111111111';
const GONE = '33333333-3333-4333-8333-333333333333';
const entry = (id: string, orgId?: string | null) => ({
  id, orgId, timestamp: '2026-09-05T10:00:00.000Z', action: 'user.login', resource: 'a sign-in', resourceType: 'user',
  details: '{}', ipAddress: '10.0.0.1', result: 'success', user: { name: 'Dana Reed', email: '', role: 'user' },
});

const allOrganizations = { allOrgs: true, currentOrgId: null };
beforeEach(() => {
  window.history.replaceState(null, '', '/audit');
  session.scope = 'partner';
  session.refused.clear();
  useOrgStore.setState({
    ...allOrganizations, organizationsLoaded: true, organizationsFailure: null, organizations: [{ id: ACME, name: 'Acme Dental' }] as never,
  });
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async () =>
    new Response(JSON.stringify({ entries: [entry('of-org', ACME), entry('of-partner', null), entry('of-deleted', GONE), entry('unsaid')] }), { status: 200 }));
});

async function open(orgId?: string) {
  render(<AuditLogViewer orgId={orgId} />);
  const table = await screen.findByRole('table');
  await within(table).findAllByText('Dana Reed');
  return table;
}
const heads = (table: HTMLElement) => within(table).getAllByRole('columnheader').map((th) => th.textContent);
const cell = (id: string) => screen.getByTestId(`audit-table-row-${id}`).querySelectorAll('td')[1]!;
const card = (id: string) => screen.getByTestId(`audit-cards-card-${id}`);

describe('the audit trail while all organizations are in view', () => {
  it('has the organization after the time, as a link to its record', async () => {
    const table = await open();
    expect(heads(table).slice(0, 3)).toEqual([expect.stringMatching(/^Timestamp/), 'Organization', 'User']);
    expect(within(cell('of-org')).getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', `/organizations/${ACME}`);
  });

  it('gives the whole name as a title, for a cell that cuts it off', async () => {
    await open();
    expect(within(cell('of-org')).getByTitle('Acme Dental')).toBeInTheDocument();
  });

  it('calls an entry of the whole partner partner-wide', async () => {
    await open();
    expect(cell('of-partner')).toHaveTextContent(/^Partner-wide$/);
  });

  it('says that the organization is unknown when it was deleted, and never shows an id', async () => {
    await open();
    expect(cell('of-deleted')).toHaveTextContent(/^Unknown$/);
    expect(document.body.textContent).not.toContain(GONE);
  });

  it('does not call an entry partner-wide when the answer does not say whose it is', async () => {
    await open();
    expect(cell('unsaid')).toHaveTextContent('Not reported');
  });

  it('does not call an organization unknown before the list of organizations is read', async () => {
    useOrgStore.setState({ organizationsLoaded: false, organizations: [] });
    await open();
    expect(cell('of-org').textContent).toBe('');
    expect(cell('of-partner')).toHaveTextContent('Partner-wide');
  });

  it('says unknown when the list of organizations could not be read', async () => {
    useOrgStore.setState({ organizationsLoaded: false, organizationsFailure: 'failed', organizations: [] });
    await open();
    expect(cell('of-org')).toHaveTextContent(/^Unknown$/);
  });

  it('shows the name as text to a person who may not open organizations', async () => {
    session.refused.add('organizations:read');
    await open();
    expect(cell('of-org')).toHaveTextContent('Acme Dental');
    expect(within(cell('of-org')).queryByRole('link')).toBeNull();
  });

  it('has it on the card of a phone', async () => {
    await open();
    expect(card('of-org')).toHaveTextContent('Organization');
    expect(within(card('of-org')).getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', `/organizations/${ACME}`);
    expect(card('of-partner')).toHaveTextContent('Partner-wide');
  });
});

describe('the audit trail of one organization', () => {
  it('has no such column with one organization chosen', async () => {
    useOrgStore.setState({ allOrgs: false, currentOrgId: ACME });
    const table = await open();
    expect(heads(table)).not.toContain('Organization');
    expect(table).not.toHaveTextContent('Acme Dental');
    expect(card('of-org')).not.toHaveTextContent('Acme Dental');
  });

  it("has no such column on the organization's own Activity tab, whatever the header says", async () => {
    expect(heads(await open(ACME))).not.toContain('Organization');
  });
});

describe('the details of an entry', () => {
  const details = async (id: string) => {
    fireEvent.click(within(screen.getByTestId(`audit-table-row-${id}`)).getByRole('button', { name: 'View details' }));
    return within(await screen.findByRole('dialog'));
  };

  it('name the organization, with the link', async () => {
    await open();
    const line = (await details('of-org')).getByTestId('audit-detail-organization');
    expect(line).toHaveTextContent('Organization: Acme Dental');
    expect(within(line).getByRole('link')).toHaveAttribute('href', `/organizations/${ACME}`);
  });

  it('say partner-wide for an entry of the whole partner', async () => {
    await open();
    expect((await details('of-partner')).getByTestId('audit-detail-organization')).toHaveTextContent('Organization: Partner-wide');
  });

  it('say nothing of it when the answer did not', async () => {
    await open();
    expect((await details('unsaid')).queryByTestId('audit-detail-organization')).toBeNull();
  });
});
