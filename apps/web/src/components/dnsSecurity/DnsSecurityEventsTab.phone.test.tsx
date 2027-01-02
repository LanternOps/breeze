import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import DnsSecurityEventsTab from './DnsSecurityEventsTab';

const { eventsRequest, denied, scope } = vi.hoisted(() => ({ eventsRequest: vi.fn(), denied: new Set<string>(), scope: { all: false } }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: async (url: string, init?: RequestInit) =>
    url === '/dns-security/integrations' ? new Response('{"data":[]}') : eventsRequest(url, init),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !denied.has(`${r}:${a}`) }),
}));
vi.mock('../security/RowOrganization', () => ({
  useShowRowOrganization: () => scope.all,
  RowOrganization: ({ orgId }: { orgId: string }) => <span>{`organization ${orgId}`}</span>,
}));

const DOMAIN = `${'very-long-label'.repeat(8)}.example.com`;
const event = {
  id: 'a', orgId: 'org-1', timestamp: '2026-10-27T10:00:00.000Z', domain: DOMAIN, queryType: 'A', action: 'blocked',
  category: 'malware', threatType: 'trojan', sourceIp: null, sourceHostname: null,
  deviceId: 'dev-1', deviceHostname: 'host-a', deviceDisplayName: 'Front desk', integrationId: 'int-1',
};
const rows = [event, { ...event, id: 'b', domain: 'b.example.com', action: 'allowed', category: null, deviceId: null, deviceHostname: null, deviceDisplayName: null, integrationId: null }];

async function open() {
  eventsRequest.mockImplementation(async () => new Response(JSON.stringify({ data: rows, pagination: { total: 2 } })));
  render(<DnsSecurityEventsTab />);
  await screen.findAllByText(DOMAIN);
  return screen.getByRole('table');
}

beforeEach(() => {
  window.location.hash = '';
  eventsRequest.mockReset();
  denied.clear();
  scope.all = false;
});

describe('DNS events as a table', () => {
  const heads = (table: HTMLElement) => within(table).getAllByRole('columnheader').map((th) => th.textContent);

  it('has its columns in their order, and the organization with all of them in view', async () => {
    scope.all = true;
    expect(heads(await open())).toEqual(['When', 'Device', 'Organization', 'Domain', 'Category', 'Action', expect.stringMatching(/actions$/i)]);
  });

  it('offers the rule on an event of an integration, and to no one who may not change it', async () => {
    const table = await open();
    expect(within(table).getAllByTestId(/^dns-event-rule-/).map((b) => b.dataset.testid)).toEqual(['dns-event-rule-a']);
  });

  it('has no column for actions for a person who may not change rules', async () => {
    denied.add('organizations:write');
    const table = await open();
    expect(heads(table)).toEqual(['When', 'Device', 'Domain', 'Category', 'Action']);
    expect(screen.queryByTestId('dns-event-rule-a')).toBeNull();
  });
});

describe('DNS events as cards on a phone', () => {
  const card = (id: string) => within(screen.getByTestId('dns-events-cards')).getByTestId(`dns-events-cards-card-${id}`);

  it('opens with the domain, and has the device, the category and what was done below it', async () => {
    scope.all = true;
    await open();
    const first = card('a');
    expect(first.textContent!.indexOf(DOMAIN)).toBe(0);
    for (const text of ['Front desk', 'host-a', 'organization org-1', 'trojan', 'blocked']) expect(first).toHaveTextContent(text);
    expect(within(first).getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/dev-1');
    expect(within(first).queryByText('Domain')).toBeNull();
  });

  it('allows the domain from the card, and has no bar of actions where there is none', async () => {
    await open();
    expect(screen.queryByTestId('dns-events-cards-card-actions-b')).toBeNull();
    fireEvent.click(within(card('a')).getByRole('button', { name: `Allow ${DOMAIN}` }));
    expect(screen.getByRole('dialog')).toHaveTextContent(DOMAIN);
  });

  it('offers no rule on a card to a person who may not change rules', async () => {
    denied.add('organizations:write');
    await open();
    expect(within(screen.getByTestId('dns-events-cards')).queryByRole('button')).toBeNull();
  });

  it('shows a missing category as in the table', async () => {
    const table = await open();
    for (const place of [card('b'), within(table).getAllByRole('row')[2]!]) expect(within(place).getByText('Not reported')).toBeInTheDocument();
  });
});
