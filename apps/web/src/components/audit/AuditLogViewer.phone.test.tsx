import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import AuditLogViewer from './AuditLogViewer';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const USER = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const LONG_DETAIL = `C:\\${'a'.repeat(300)}`;
const full = {
  id: 'log-1',
  timestamp: '2026-09-05T10:00:00.000Z',
  user: { id: USER, name: 'Dana Reed', email: 'dana@acme.test', role: 'user' },
  action: 'device.update',
  resource: { type: 'device', id: DEVICE, name: 'edge-01' },
  result: 'success',
  ipAddress: '10.0.0.1',
  userAgent: 'agent-of-the-browser',
  sessionId: 'session-7',
  details: { path: LONG_DETAIL },
};
const bare = { id: 'log-2', timestamp: '2026-09-04T10:00:00.000Z', action: 'user.login', resource: '', details: '', ipAddress: '' };

async function open() {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) =>
    new Response(JSON.stringify(url === '/users' ? { data: [{ id: USER }] } : { data: [full, bare], pagination: { total: 2, totalPages: 1 } }), { status: 200 }));
  render(<AuditLogViewer orgId="org-1" />);
  const table = await screen.findByRole('table');
  // A name is a link once the list of users is read.
  await within(table).findByRole('link', { name: 'Dana Reed' });
  return table;
}

beforeEach(() => {
  window.history.replaceState(null, '', '/audit');
  vi.mocked(fetchWithAuth).mockReset();
});

describe('the audit trail as a table', () => {
  it('has its columns in their order, the newest entry first, and asks once', async () => {
    const table = await open();
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(
      [expect.stringMatching(/^Timestamp/), 'User', 'Action', 'Result', 'Resource', 'Details', 'IP']);
    const [, first, second] = within(table).getAllByRole('row');
    expect(first).toHaveTextContent('Dana Reed');
    expect(first).toHaveTextContent('10.0.0.1');
    expect(second).not.toHaveTextContent('Dana Reed');
    expect(vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url !== '/users').map(([url, init]) => [url, (init as { orgIdOverride?: string }).orgIdOverride]))
      .toEqual([['/audit-logs?page=1&limit=25&skipCount=true', 'org-1']]);
  });

  it('links the person and the resource, opens a row, and opens the entry', async () => {
    const table = await open();
    expect(within(table).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([`/settings/users#${USER}`, `/devices/${DEVICE}`]);
    fireEvent.click(within(table).getAllByTestId('audit-row-toggle')[0]!);
    expect(within(table).getByText('session-7')).toBeInTheDocument();
    fireEvent.click(within(table).getAllByTestId('audit-row-toggle')[0]!);
    expect(within(table).queryByText('session-7')).toBeNull();
    fireEvent.click(within(table).getAllByRole('button', { name: 'View details' })[0]!);
    expect(await screen.findByRole('dialog')).toHaveTextContent('agent-of-the-browser');
  });
});

describe('the audit trail on a narrow window', () => {
  it('has one "View details" for each row, in its first cell, and only the text under Details', async () => {
    const table = await open();
    const heads = within(table).getAllByRole('columnheader').map((th) => th.textContent);
    for (const row of within(table).getAllByRole('row').slice(1)) {
      const button = within(row).getByRole('button', { name: 'View details' });
      expect(within(row).getAllByRole('cell')[0]).toContainElement(button);
    }
    expect(within(within(table).getAllByRole('row')[1]!).getAllByRole('cell')[heads.indexOf('Details')]).toHaveTextContent(LONG_DETAIL);
  });
});

describe('the audit trail as cards on a phone', () => {
  const card = (id: string) => within(screen.getByTestId('audit-cards')).getByTestId(`audit-cards-card-${id}`);

  it('says who did what, to what, and how it ended, with the links of the table', async () => {
    await open();
    const first = card('log-1');
    for (const text of ['Dana Reed', 'dana@acme.test', 'Succeeded', 'edge-01', '10.0.0.1']) expect(first).toHaveTextContent(text);
    expect(within(first).getByTestId('audit-action-badge')).toBeInTheDocument();
    expect(within(first).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([`/settings/users#${USER}`, `/devices/${DEVICE}`]);
    expect(within(first).queryByText('Action')).toBeNull();
  });

  it('opens the lines below the card, and the entry, from the card', async () => {
    await open();
    const cards = screen.getByTestId('audit-cards');
    const toggle = within(card('log-1')).getByRole('button', { name: 'Full Details' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(cards).getByText('session-7')).toBeInTheDocument();
    fireEvent.click(within(card('log-1')).getByRole('button', { name: 'View details' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('agent-of-the-browser');
  });

  it('shows a missing value as in the table', async () => {
    const table = await open();
    for (const place of [card('log-2'), within(table).getAllByRole('row')[2]!]) {
      // User, result, resource, details and IP.
      expect(within(place).getAllByText('Not reported')).toHaveLength(5);
    }
  });

  it('puts nothing of an entry into a title or the address', async () => {
    await open();
    fireEvent.click(within(card('log-1')).getByRole('button', { name: 'Full Details' }));
    expect([...document.querySelectorAll('[title]')].map((el) => el.getAttribute('title')).join()).not.toMatch(/aaaa|dana|session-7/);
    expect(window.location.href).not.toMatch(/aaaa|dana|session-7/);
  });
});
