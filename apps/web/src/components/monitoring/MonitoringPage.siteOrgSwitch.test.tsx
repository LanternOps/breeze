import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitoringPage from './MonitoringPage';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// #14512 — a site in the hash can belong to another organization than the
// header shows; the page then switches in place. The Templates tab and the add
// dialog wait for that. Real template components, dialog, org store and switch:
// the API stand-in answers for the organization the header shows at that time.
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('./MonitoringAssetsDashboard', () => ({ default: () => <div data-testid="assets-tab" /> }));
vi.mock('../monitors/NetworkMonitorList', () => ({ default: () => null }));

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SITE_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SITE_B2 = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const org = (id: string, name: string) => ({ id, partnerId: 'p', name, status: 'active' as const, createdAt: '' });
const template = (id: string, name: string) => ({ id, name, source: 'custom', vendor: 'V', deviceClass: 'switch', description: '', oids: [{ id: 'o1', oid: '1.3.6.1', name: 'x', type: 'Gauge' }] });
const TEMPLATES: Record<string, unknown[]> = {
  [ORG_A]: [template('tpl-a1', 'Alpha one'), template('tpl-a2', 'Alpha two')],
  [ORG_B]: [template('tpl-b1', 'Bravo one')],
};
const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const fetchMock = vi.mocked(fetchWithAuth);
let calls: { method: string; url: string; org: string | null; body?: string }[];
let siteAnswer: () => Promise<Response>;
const siteOk = () => Promise.resolve(res({ id: SITE_B, name: 'Bravo HQ', orgId: ORG_B }));
const reads = () => calls.filter((c) => c.url === '/snmp/templates' && c.method === 'GET').map((c) => c.org);

function open(hash: string) {
  window.history.replaceState({}, '', `/monitoring${hash}`);
  return render(<MonitoringPage />);
}
async function goTo(hash: string) {
  await act(async () => {
    window.history.replaceState({}, '', `/monitoring${hash}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}
const nameField = () => screen.queryByPlaceholderText<HTMLInputElement>('Core Switch Template')
  ?? document.querySelector<HTMLInputElement>('#snmp-template-editor input[type="text"]');
const chip = () => screen.queryByTestId('site-scope-chip');

beforeEach(() => {
  calls = [];
  siteAnswer = siteOk;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const current = useOrgStore.getState().currentOrgId;
    calls.push({ method: init?.method ?? 'GET', url, org: current, body: init?.body as string | undefined });
    if (url === `/orgs/sites/${SITE_B}`) return siteAnswer();
    if (url.startsWith('/orgs/sites')) {
      return res({ data: current === ORG_B ? [{ id: SITE_B, orgId: ORG_B, name: 'Bravo HQ' }, { id: SITE_B2, orgId: ORG_B, name: 'Bravo Depot' }] : [{ id: 'site-a', orgId: ORG_A, name: 'Alpha HQ' }] });
    }
    if (url === '/snmp/templates') return res({ data: TEMPLATES[current ?? ''] ?? [] });
    if (url === '/snmp/oids/validate') return res({ data: { results: [] } });
    if (url.startsWith('/snmp/templates/')) return res({ data: template(url.split('/').pop()!, 'Saved') });
    if (url === '/devices/network') return res({ id: 'asset-new' }, 201);
    return res({ data: [] });
  });
  useOrgStore.setState({
    currentOrgId: ORG_A, allOrgs: false, organizations: [org(ORG_A, 'Alpha'), org(ORG_B, 'Bravo')] as never,
    organizationsLoaded: true, error: null, sites: [{ id: 'site-a', orgId: ORG_A, name: 'Alpha HQ' }] as never,
  });
});

describe('Templates tab with a site of another organization', () => {
  it('waits for the organization, then lists, fills and saves its templates only', async () => {
    let answer!: (r: Response) => void;
    siteAnswer = () => new Promise((resolve) => { answer = resolve; });
    open(`#templates&site=${SITE_B}`);
    expect(chip()).toHaveAttribute('data-status', 'pending');
    await act(async () => { await Promise.resolve(); });
    expect(nameField()).toBeNull();
    expect(reads()).toEqual([]);

    await act(async () => answer(res({ id: SITE_B, name: 'Bravo HQ', orgId: ORG_B })));
    await waitFor(() => expect(nameField()).toHaveValue('Bravo one'));
    expect(useOrgStore.getState().currentOrgId).toBe(ORG_B);
    expect(new Set(reads())).toEqual(new Set([ORG_B]));
    expect(screen.queryByText(/Alpha/)).toBeNull();
    expect(chip()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /save template/i }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => [c.url, c.org])).toEqual([['/snmp/templates/tpl-b1', ORG_B]]);
  });

  it('an open editor is replaced when the hash moves to such a site', async () => {
    open('#templates');
    await waitFor(() => expect(nameField()).toHaveValue('Alpha one'));
    fireEvent.click((await screen.findAllByRole('button', { name: /edit/i })).at(-1)!);
    await waitFor(() => expect(nameField()).toHaveValue('Alpha two'));

    await goTo(`#templates&site=${SITE_B}`);
    await waitFor(() => expect(nameField()).toHaveValue('Bravo one'));
    expect(screen.queryByText(/Alpha/)).toBeNull();
  });

  it('an open editor is replaced when the organization changes under it', async () => {
    open('#templates');
    await waitFor(() => expect(nameField()).toHaveValue('Alpha one'));
    await act(async () => useOrgStore.getState().selectOrganization(ORG_B));
    await waitFor(() => expect(nameField()).toHaveValue('Bravo one'));
    expect(screen.queryByText(/Alpha/)).toBeNull();
  });

  it.each([[403, 'forbidden'], [404, 'notFound'], [500, 'error']])('a %i on the site shows why, the way out, and the organization in the header', async (status, state) => {
    siteAnswer = () => Promise.resolve(res({}, status));
    open(`#templates&site=${SITE_B}`);
    await waitFor(() => expect(nameField()).toHaveValue('Alpha one'));
    expect(chip()).toHaveAttribute('data-status', state);
    // The templates are listed, so the chip must not say a list is held back.
    expect(screen.queryByTestId('site-scope-chip-no-rows')).toBeNull();
    expect(screen.getByTestId('site-scope-chip-remove')).toBeInTheDocument();
  });

  const failedThenRetry = async (type?: string) => {
    siteAnswer = () => Promise.resolve(res({}, 500));
    open(`#templates&site=${SITE_B}`);
    await waitFor(() => expect(nameField()).toHaveValue('Alpha one'));
    if (type) fireEvent.change(nameField()!, { target: { value: type } });
    let answer!: (r: Response) => void;
    siteAnswer = () => new Promise((resolve) => { answer = resolve; });
    fireEvent.click(screen.getByTestId('site-scope-chip-retry'));
    await waitFor(() => expect(chip()).toHaveAttribute('data-status', 'pending'));
    return (site: object, status = 200) => act(async () => answer(res(site, status)));
  };

  it('Retry keeps the open editor until the organization changes', async () => {
    const answer = await failedThenRetry();
    expect(nameField()).toHaveValue('Alpha one');
    await answer({ id: SITE_B, name: 'Bravo HQ', orgId: ORG_B });
    await waitFor(() => expect(nameField()).toHaveValue('Bravo one'));
  });

  it('typed text survives Retry', async () => {
    const answer = await failedThenRetry('Half typed');
    expect(nameField()).toHaveValue('Half typed');
    await answer({}, 500);
    expect(chip()).toHaveAttribute('data-status', 'error');
    expect(nameField()).toHaveValue('Half typed');
  });

  it('asks before the organization of the site replaces typed text, and keeps both on Stay', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const answer = await failedThenRetry('Half typed');
    await answer({ id: SITE_B, name: 'Bravo HQ', orgId: ORG_B });
    await waitFor(() => expect(chip()).toHaveAttribute('data-status', 'mismatch'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(nameField()).toHaveValue('Half typed');
    expect(useOrgStore.getState().currentOrgId).toBe(ORG_A);
    confirm.mockRestore();
  });

  it('a site of an organization the header does not offer is a mismatch over the current templates', async () => {
    useOrgStore.setState({ organizations: [org(ORG_A, 'Alpha')] as never });
    open(`#templates&site=${SITE_B}`);
    await waitFor(() => expect(nameField()).toHaveValue('Alpha one'));
    expect(chip()).toHaveAttribute('data-status', 'mismatch');
  });
});

describe('Add network asset with a site of another organization', () => {
  it('opens once the organization is settled, with the site chosen, and adds there', async () => {
    let answer!: (r: Response) => void;
    siteAnswer = () => new Promise((resolve) => { answer = resolve; });
    open(`#add-network-asset&site=${SITE_B}`);
    await waitFor(() => expect(chip()).toHaveAttribute('data-status', 'pending'));
    expect(screen.queryByTestId('asset-label')).toBeNull();

    await act(async () => answer(res({ id: SITE_B, name: 'Bravo HQ', orgId: ORG_B })));
    expect(await screen.findByTestId('asset-label')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('asset-site')).toHaveValue(SITE_B));
    fireEvent.change(screen.getByTestId('asset-label'), { target: { value: 'Switch' } });
    fireEvent.change(screen.getByTestId('asset-ip'), { target: { value: '10.0.0.2' } });
    await act(async () => { fireEvent.click(screen.getByTestId('asset-submit')); });
    const post = calls.find((c) => c.method === 'POST' && c.url === '/devices/network')!;
    expect(JSON.parse(post.body!)).toMatchObject({ orgId: ORG_B, siteId: SITE_B });
  });

  it('a dialog left open keeps nothing of the organization that was left', async () => {
    open('#add-network-asset');
    // One site in the organization: the dialog chooses it.
    await waitFor(() => expect(screen.getByTestId('asset-site')).toHaveValue('site-a'));
    fireEvent.change(screen.getByTestId('asset-label'), { target: { value: 'Alpha switch' } });
    await goTo(`#add-network-asset&site=${SITE_B}`);
    await waitFor(() => expect(screen.getByTestId('asset-site')).toHaveValue(SITE_B));
    expect(screen.getByTestId('asset-label')).toHaveValue('');
  });
});
