import '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LogSearch from './LogSearch';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: (select: (s: unknown) => unknown) => select({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } }) }));
const denied = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !denied.has(`${r}:${a}`) }),
}));
const orgState = vi.hoisted(() => ({ currentOrgId: 'org-1' as string | null, organizations: [{ id: 'org-1', name: 'Acme' }] }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: typeof orgState) => unknown) => selector(orgState),
}));

const MESSAGE = `The disk reported an error at ${'x'.repeat(400)} and then stopped.`;
const full = {
  log: { id: 'l1', timestamp: '2026-09-05T10:00:00.000Z', level: 'error', category: 'hardware', source: 'ntfs', eventId: '55', message: MESSAGE, deviceId: 'dev-1', orgId: 'org-1' },
  device: { id: 'dev-1', hostname: 'ws-01', displayName: 'Front desk', siteId: 's1' },
  site: { id: 's1', name: 'Main office' },
};
const bare = { log: { ...full.log, id: 'l2', source: '', message: '' }, device: null, site: null };

async function open() {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(
    url === '/logs/search' ? { results: [full, bare], total: 2, limit: 100, offset: 0, hasMore: false } : { data: [] }), { status: 200 }));
  render(<LogSearch />);
  await screen.findAllByText(MESSAGE);
  return screen.getByRole('table');
}

beforeEach(() => {
  window.history.replaceState(null, '', '/logs');
  denied.clear();
});

describe('found logs as a table', () => {
  it('has its columns in their order, and the links of the device and its site', async () => {
    const table = await open();
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(
      ['Timestamp', 'Level', 'Category', 'Source', 'Message', 'Device']);
    const [, row] = within(table).getAllByRole('row');
    expect(within(row!).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/devices/dev-1', '/sites/s1']);
  });

  it('names the site without a link to a person who may not read sites', async () => {
    denied.add('sites:read');
    const table = await open();
    expect(within(table).getByText('Main office').closest('a')).toBeNull();
  });
});

describe('found logs as cards on a phone', () => {
  const card = (id: string) => within(screen.getByTestId('log-search-cards')).getByTestId(`log-search-cards-card-${id}`);

  it('opens with the whole message, and has when, how bad, from where and which device below it', async () => {
    await open();
    const first = card('l1');
    const message = within(first).getByText(MESSAGE);
    expect(message.closest('.truncate, [class^="line-clamp"], [class*=" line-clamp"]')).toBeNull();
    for (const text of ['Error', 'Hardware', 'ntfs', 'Front desk', 'ws-01', 'Main office']) expect(first).toHaveTextContent(text);
    expect(first.textContent!.indexOf(MESSAGE)).toBe(0);
    expect(within(first).queryByText('Message')).toBeNull();
    expect(within(first).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/devices/dev-1', '/sites/s1']);
  });

  it('shows a missing message and source as in the table', async () => {
    const table = await open();
    for (const place of [card('l2'), within(table).getAllByRole('row')[2]!]) {
      expect(within(place).getAllByText('Not reported')).toHaveLength(2);
      expect(place).toHaveTextContent('Unknown site');
    }
  });

  it('puts no message into a title or the address', async () => {
    await open();
    expect([...document.querySelectorAll('[title]')].map((el) => el.getAttribute('title')).join()).not.toContain('disk');
    expect(window.location.href).not.toContain('disk');
  });
});
