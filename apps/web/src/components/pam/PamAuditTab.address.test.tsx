/** The filters and the page of the audit, kept in the address. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
}));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));

import PamPage from './PamPage';
import { DEFAULT_AUDIT_FILTERS, parseAuditHash, writeAuditHash } from './requestsHash';
import { useOrgStore } from '../../stores/orgStore';
import { giveTabsRoom } from '../../testUtils/tabWidths';
import { answer, serve } from '../security/readStatesTestKit';

const LIST = '/pam/elevation-requests';
const lastRead = () => new URL(String(fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith(LIST)).at(-1)![0]), 'http://x').searchParams;
const field = (name: string) => screen.getByTestId(`pam-audit-filter-${name}`);
const choose = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

beforeEach(() => {
  window.location.hash = '#audit';
  serve(fetchWithAuth, {
    [LIST]: () => answer({
      requests: [{
        id: 'r1', orgId: 'o', deviceId: 'd', deviceHostname: 'PC', flowType: 'uac_intercept', subjectUsername: 'jdoe', reason: '',
        targetExecutablePath: 'a.exe', status: 'denied', requestedAt: '2026-06-10T12:00:00Z',
      }],
      pagination: { page: 1, limit: 50, total: 340 },
    }),
  });
});
giveTabsRoom();

describe('The audit', () => {
  it('opens with the filters and the page that the address names', async () => {
    window.location.hash = '#audit&auditStatus=denied&auditFlow=ai_tool_action&auditFrom=2026-06-01&auditTo=2026-06-30&auditPage=3';
    render(<PamPage />);
    await screen.findByTestId('pam-audit-row-r1');
    expect(field('status')).toHaveValue('denied');
    expect(field('flow')).toHaveValue('ai_tool_action');
    expect(field('from')).toHaveValue('2026-06-01');
    expect(field('to')).toHaveValue('2026-06-30');
    await waitFor(() => expect(lastRead().get('page')).toBe('3'));
    expect(Object.fromEntries(lastRead())).toMatchObject({
      status: 'denied', flowType: 'ai_tool_action', from: new Date('2026-06-01T00:00:00').toISOString(),
    });
  });

  it('shows the same list after a reload, also its page', async () => {
    const first = render(<PamPage />);
    await screen.findByTestId('pam-audit-row-r1');
    choose('status', 'denied');
    choose('from', '2026-06-01');
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await waitFor(() => expect(lastRead().get('page')).toBe('2'));
    expect(window.location.hash).toBe('#audit&auditStatus=denied&auditFrom=2026-06-01&auditPage=2');
    const before = lastRead().toString();
    first.unmount();
    fetchWithAuth.mockClear();
    render(<PamPage />);
    await screen.findByTestId('pam-audit-row-r1');
    await waitFor(() => expect(lastRead().toString()).toBe(before));
  });

  it('starts another filter at its first page', async () => {
    window.location.hash = '#audit&auditPage=3';
    render(<PamPage />);
    await screen.findByTestId('pam-audit-row-r1');
    choose('flow', 'tech_jit_admin');
    expect(window.location.hash).toBe('#audit&auditFlow=tech_jit_admin');
    await waitFor(() => expect(lastRead().get('page')).toBe('1'));
  });

  it('Back brings the filter that was chosen before; a date is one step, however often its text changes', async () => {
    render(<PamPage />);
    await screen.findByTestId('pam-audit-row-r1');
    choose('status', 'denied');
    const before = window.history.length;
    for (const year of ['0002', '0020', '0202', '2026']) choose('from', `${year}-06-01`);
    expect(window.location.hash).toBe('#audit&auditStatus=denied&auditFrom=2026-06-01');
    expect(window.history.length).toBe(before + 1);
    act(() => window.history.back());
    await waitFor(() => expect(field('from')).toHaveValue(''));
    expect(field('status')).toHaveValue('denied');
  });

  it('typing another year over a date is no step for Back, and never takes the date out of the address', async () => {
    window.location.hash = '#audit&auditFrom=2026-06-01';
    render(<PamPage />);
    await screen.findByTestId('pam-audit-row-r1');
    const before = window.history.length;
    choose('from', '0002-06-01');
    expect(window.location.hash).toBe('#audit&auditFrom=2026-06-01');
    for (const year of ['0020', '0202', '2025']) choose('from', `${year}-06-01`);
    expect(window.location.hash).toBe('#audit&auditFrom=2025-06-01');
    expect(window.history.length).toBe(before);
    choose('from', '');
    expect(window.location.hash).toBe('#audit');
  });

  it('starts at the first page of another organization, with the filters kept', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizationsLoaded: false, organizations: [], error: null } as never);
    window.location.hash = '#audit&auditStatus=denied&auditPage=3';
    render(<PamPage />);
    // The page in the address holds when the organization is only found out after the start.
    act(() => useOrgStore.setState({ currentOrgId: 'org-1' } as never));
    await waitFor(() => expect(lastRead().get('page')).toBe('3'));
    await screen.findByTestId('pam-audit-row-r1');
    fetchWithAuth.mockClear();
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    await screen.findByTestId('pam-audit-row-r1');
    const pages = fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(LIST)).map((url) => new URL(url, 'http://x').searchParams.get('page'));
    expect(new Set(pages)).toEqual(new Set(['1']));
    expect(lastRead().get('status')).toBe('denied');
    expect(window.location.hash).toBe('#audit&auditStatus=denied');
    expect(field('status')).toHaveValue('denied');
  });

  it('the requests too start at the first page of another organization', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: false, organizations: [], error: null } as never);
    window.location.hash = '#requests&status=denied&page=3';
    render(<PamPage />);
    await waitFor(() => expect(lastRead().get('page')).toBe('3'));
    await screen.findByTestId('pam-request-row-r1');
    fetchWithAuth.mockClear();
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    await screen.findByTestId('pam-request-row-r1');
    await waitFor(() => expect(lastRead().get('page')).toBe('1'));
    expect(window.location.hash).toBe('#requests&status=denied');
  });

  it('does not take the filters of the Requests tab for its own', async () => {
    window.location.hash = '#audit&status=denied&page=4';
    render(<PamPage />);
    await screen.findByTestId('pam-audit-row-r1');
    expect(field('status')).toHaveValue('');
    expect(lastRead().get('page')).toBe('1');
  });
});

describe('The address of the audit', () => {
  it('is read back as it was written', () => {
    const filters = { status: 'revoked', flowType: 'uac_intercept', from: '2026-01-31', to: '2026-02-28', page: 7 } as const;
    expect(parseAuditHash(writeAuditHash('#audit', filters))).toEqual(filters);
    expect(writeAuditHash(writeAuditHash('#audit', filters), DEFAULT_AUDIT_FILTERS)).toBe('#audit');
  });

  it.each(['auditStatus=nonsense', 'auditFlow=x', 'auditFrom=2026-02-31', 'auditTo=yesterday', 'auditPage=-1', 'auditPage=1.5'])(
    'leaves out what it cannot read: %s', (part) => {
      expect(parseAuditHash(`#audit&${part}`)).toEqual(DEFAULT_AUDIT_FILTERS);
    });
});
