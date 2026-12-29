/**
 * The add and create buttons of an organization's tabs, per permission. Each is
 * the one its route asks for: sites:write, contracts:write (service),
 * documents:write, tickets:write.
 */
import '@/lib/i18n';
import type { ReactElement } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OrgSitesTab from './OrgSitesTab';
import OrgServiceTab from './OrgServiceTab';
import OrgDocumentsTab from './OrgDocumentsTab';
import OrgTicketsTab from './OrgTicketsTab';
import type { OrgFetch } from './orgRecordFetch';
import { useAuthStore } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/components/deliverables/DeliverableTable', () => ({ default: () => null }));

const orgFetch = fetchMock as unknown as OrgFetch;
const ORG = '11111111-1111-4111-8111-111111111111';
const SITE = { id: 'site-1', name: 'Downtown Office', timezone: 'UTC', deviceCount: 0 };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

const TABS: Array<[name: string, tab: () => ReactElement, permission: string, ids: string[]]> = [
  ['sites', () => <OrgSitesTab orgId={ORG} orgName="Acme" />, 'sites:write', ['button:Add site']],
  ['service', () => <OrgServiceTab orgId={ORG} orgFetch={orgFetch} />, 'contracts:write', ['org-service-add', 'org-service-apply-template']],
  ['documents', () => <OrgDocumentsTab orgId={ORG} orgName="Acme" orgFetch={orgFetch} />, 'documents:write', ['org-documents-upload-open']],
  ['tickets', () => <OrgTicketsTab orgId={ORG} orgFetch={orgFetch} />, 'tickets:write', ['org-tickets-new']],
];
const find = (id: string) => (id.startsWith('button:')
  ? screen.queryByRole('button', { name: id.slice('button:'.length) })
  : screen.queryByTestId(id));

function signIn(permissions: string[] | undefined) {
  useAuthStore.setState({
    user: { id: 'u-1', permissions: permissions?.map((key) => ({ resource: key.split(':')[0], action: key.split(':')[1] })) } as never,
  });
}
async function show(tab: () => ReactElement) {
  render(tab());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async (url: string) => json({ data: String(url).startsWith('/orgs/sites') ? [SITE] : [] }));
});

describe.each(TABS)('the %s tab', (_name, tab, permission, ids) => {
  const read = permission.replace(':write', ':read');
  it.each([
    ['with the permission', [read, permission], true],
    ['with the read permission alone', [read], false],
    ['while permissions load', undefined, false],
  ] as const)('%s', async (_case, permissions, offered) => {
    signIn(permissions && [...permissions]);
    await show(tab);
    for (const id of ids) expect(find(id) !== null, id).toBe(offered);
  });
});

it('a reader sees every site, opens it, and is offered no Delete', async () => {
  signIn(['sites:read']);
  await show(() => <OrgSitesTab orgId={ORG} orgName="Acme" />);
  expect(screen.getByTestId('sites-list-table-row-site-1')).toHaveTextContent('Downtown Office');
  const menu = screen.queryAllByTestId('sites-list-menu-site-1')[0];
  if (menu) fireEvent.click(menu);
  expect(screen.queryByTestId('sites-list-action-delete-site-1')).toBeNull();
  fireEvent.click(screen.getAllByTestId('sites-list-inline-open-site-1')[0]!);
  await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/settings/sites/site-1'));
});

describe('a document in the list', () => {
  const DOC = {
    id: 'd-1', orgId: ORG, title: 'Firewall baseline', description: null, category: 'baseline', contentType: 'application/pdf',
    byteSize: 2048, sha256: 'a'.repeat(64), originalFilename: 'fw.pdf', uploadedByUserId: 'u1', portalVisible: true,
    supersedesDocumentId: null, supersededByDocumentId: null, createdAt: '2026-10-01T00:00:00.000Z',
  };
  it.each([
    ['documents:write', ['documents:read', 'documents:write'], true],
    ['the read permission alone', ['documents:read'], false],
    ['permissions not loaded yet', undefined, false],
  ] as const)('%s: Replace, Delete and the portal tick box', async (_case, permissions, offered) => {
    fetchMock.mockImplementation(async () => json({ data: [DOC] }));
    signIn(permissions && [...permissions]);
    await show(() => <OrgDocumentsTab orgId={ORG} orgName="Acme" orgFetch={orgFetch} />);
    // Everyone reads the row, downloads the file and sees whether the portal shows it.
    const row = screen.getByTestId('org-documents-table-row-d-1');
    expect(row).toHaveTextContent('Firewall baseline');
    expect(within(row).getByTestId('org-documents-inline-download-d-1')).toBeInTheDocument();
    expect(within(row).queryByTestId('org-document-portal-d-1') !== null, 'portal').toBe(offered);
    const menu = within(row).queryByTestId('org-documents-menu-d-1');
    if (menu) fireEvent.click(menu);
    for (const id of ['replace', 'delete']) {
      expect(screen.queryByTestId(`org-documents-action-${id}-d-1`) !== null, id).toBe(offered);
    }
    if (!offered) expect(within(row).getByTestId('org-document-portal-text-d-1')).toHaveTextContent('Yes');
  });
});
