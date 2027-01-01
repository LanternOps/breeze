// Whose an entry is: a column while all organizations are in view, and a line in the entry.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const entry = (id: string, orgId?: string | null, scope?: 'partner' | 'platform') => ({
  id, orgId, scope, timestamp: '2026-09-05T10:00:00.000Z', action: 'user.login', resource: 'a sign-in', resourceType: 'user',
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
    new Response(JSON.stringify({ entries: [entry('of-org', ACME), entry('of-partner', null), entry('of-deleted', GONE), entry('unsaid'),
      entry('of-partner-said', null, 'partner'), entry('of-platform', null, 'platform')] }), { status: 200 }));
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

  it('calls an entry that belongs to no partner the platform\'s, and one that is said to be a partner\'s partner-wide', async () => {
    await open();
    expect(cell('of-platform')).toHaveTextContent(/^Platform$/);
    expect(card('of-platform')).toHaveTextContent('Platform');
    expect(cell('of-partner-said')).toHaveTextContent(/^Partner-wide$/);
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

  it('say platform for an entry that belongs to no partner', async () => {
    await open();
    expect((await details('of-platform')).getByTestId('audit-detail-organization')).toHaveTextContent('Organization: Platform');
  });

  it('say nothing of it when the answer did not', async () => {
    await open();
    expect((await details('unsaid')).queryByTestId('audit-detail-organization')).toBeNull();
  });
});

describe('when the organization in view changes', () => {
  const OTHER = '22222222-2222-4222-8222-222222222222';
  type Call = { url: URL; orgId: string | undefined; answer: (body: unknown, status?: number) => Promise<void> };
  let calls: Call[];
  /** Every request waits for its answer. `orgId` is the organization it was asked for, as the real function puts it in. */
  beforeEach(() => {
    calls = [];
    vi.mocked(fetchWithAuth).mockImplementation((path, init) => new Promise((resolve) => {
      calls.push({
        url: new URL(path, 'http://x'),
        orgId: init?.orgIdOverride ?? useOrgStore.getState().currentOrgId ?? undefined,
        answer: async (body, status = 200) => act(async () => { resolve(new Response(JSON.stringify(body), { status })); }),
      });
    }));
  });
  const choose = (orgId: string) => act(async () => useOrgStore.setState({ allOrgs: false, currentOrgId: orgId }));
  const rows = (prefix: string, count: number) => ({ entries: Array.from({ length: count }, (_, i) => entry(`${prefix}-${i}`, null)) });
  const shown = (id: string) => screen.queryByTestId(`audit-table-row-${id}`);

  it('drops the answer for all organizations when one is chosen by itself before it comes, and reads that one', async () => {
    useOrgStore.setState({ allOrgs: false, currentOrgId: null, organizationsLoaded: false, organizations: [] });
    render(<AuditLogViewer />);
    await waitFor(() => expect(calls.map((c) => c.orgId)).toEqual([undefined]));
    await choose(ACME);
    await calls[0]!.answer(rows('all', 25));
    expect(shown('all-0')).toBeNull();
    expect(screen.getByTestId('audit-loading')).toBeInTheDocument();
    expect(calls.map((c) => c.orgId)).toEqual([undefined, ACME]);
    await calls[1]!.answer(rows('acme', 25));
    expect(shown('acme-0')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /load more/i }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect([calls[2]!.orgId, calls[2]!.url.searchParams.get('page')]).toEqual([ACME, '2']);
  });

  it('takes the rows and the open details of the former choice away at once', async () => {
    render(<AuditLogViewer />);
    await waitFor(() => expect(calls).toHaveLength(1));
    await calls[0]!.answer(rows('all', 2));
    fireEvent.click(within(shown('all-0')!).getByRole('button', { name: 'View details' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await choose(ACME);
    expect(shown('all-0')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('audit-loading')).toBeInTheDocument();
  });

  it('ignores further lines that were asked for before the change', async () => {
    useOrgStore.setState({ allOrgs: false, currentOrgId: OTHER });
    render(<AuditLogViewer />);
    await waitFor(() => expect(calls).toHaveLength(1));
    await calls[0]!.answer(rows('other', 25));
    fireEvent.click(screen.getByRole('button', { name: /load more/i }));
    await waitFor(() => expect(calls).toHaveLength(2));
    await choose(ACME);
    await calls[1]!.answer(rows('late', 25));
    expect(shown('other-0')).toBeNull();
    expect(shown('late-0')).toBeNull();
    await calls[2]!.answer(rows('acme', 1));
    expect(shown('acme-0')).not.toBeNull();
    expect(screen.getAllByTestId(/^audit-table-row-/)).toHaveLength(1);
  });

  it('opens no linked entry that was asked for before the change', async () => {
    render(<AuditLogViewer />);
    await waitFor(() => expect(calls).toHaveLength(1));
    await calls[0]!.answer({ entries: [{ ...entry('first', null), correction: { id: 'second', outcome: 'not_saved', part: 'request' } }] });
    fireEvent.click(within(shown('first')!).getByRole('button', { name: 'View details' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByTestId('audit-detail-linked-entry'));
    await waitFor(() => expect(calls).toHaveLength(2));
    await choose(ACME);
    await calls[1]!.answer(entry('second', null));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it("changes nothing on the organization's own Activity tab, which reads its own organization", async () => {
    render(<AuditLogViewer orgId={ACME} />);
    await waitFor(() => expect(calls).toHaveLength(1));
    await calls[0]!.answer(rows('acme', 2));
    await choose(OTHER);
    expect(shown('acme-0')).not.toBeNull();
    expect(calls).toHaveLength(1);
  });
});
