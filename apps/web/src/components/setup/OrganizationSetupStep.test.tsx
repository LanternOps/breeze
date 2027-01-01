import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authMocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
// The real `applyOrgId` stays: which organization a request names is what these tests are about.
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: authMocks.fetchWithAuth,
}));

import { applyOrgId, useAuthStore, type FetchWithAuthOptions } from '../../stores/auth';
import OrganizationSetupStep from './OrganizationSetupStep';
import SetupWizard from './SetupWizard';

type Reply = { status?: number; body?: unknown; unreadable?: boolean; throws?: boolean };
const ORG = { id: 'org-1', name: 'Contoso', slug: 'contoso' };
const SITE = { id: 'site-1', name: 'Main Office', orgId: 'org-1' };

/** `METHOD /path` → replies, the last one repeated. */
let replies: Record<string, Reply[]>;
const writes = () =>
  authMocks.fetchWithAuth.mock.calls
    .filter(([, init]) => init?.method && init.method !== 'GET')
    .map(([path, init]) => `${init.method} ${path}`);

function respond(path: string, init?: { method?: string }) {
  const key = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
  if (key === 'GET /orgs/sites' && !path.includes('organizationId=org-1')) throw new Error(`a sites read without its organization: ${path}`);
  const queue = replies[key];
  if (!queue) throw new Error(`unexpected request ${key}`);
  const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
  if (reply.throws) return Promise.reject(new TypeError('Failed to fetch'));
  const status = reply.status ?? 200;
  return Promise.resolve({
    ok: status < 400,
    status,
    json: async () => {
      if (reply.unreadable) throw new SyntaxError('Unexpected token <');
      return reply.body ?? null;
    },
  });
}

const save = () => screen.queryByRole('button', { name: /save & continue/i });
const submit = async () => fireEvent.click(await screen.findByRole('button', { name: /save & continue/i }));

describe('OrganizationSetupStep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    replies = {
      'GET /partner/me': [{ body: { id: 'p-1', name: 'My MSP', slug: 'my-msp' } }],
      'GET /orgs/organizations': [{ body: { data: [] } }],
      'GET /orgs/sites': [{ body: { data: [] } }],
      'POST /orgs/organizations': [{ status: 201, body: ORG }],
      'POST /orgs/sites': [{ status: 201, body: SITE }],
      'PATCH /orgs/partners/me': [{ body: {} }],
      'PATCH /orgs/organizations/org-1': [{ body: ORG }],
      'PATCH /orgs/sites/site-1': [{ body: SITE }],
    };
    authMocks.fetchWithAuth.mockImplementation(respond);
  });

  it.each([
    ['the organizations answer 500', 'GET /orgs/organizations', { status: 500 }],
    ['the organizations are not a list', 'GET /orgs/organizations', { body: { error: 'nope' } }],
    ['the sites answer 500', 'GET /orgs/sites', { status: 500 }],
    ['the sites request fails', 'GET /orgs/sites', { throws: true }],
  ] as [string, string, Reply][])('offers no Save when %s, and Retry reads again', async (_name, key, failure) => {
    if (key === 'GET /orgs/sites') replies['GET /orgs/organizations'] = [{ body: { data: [ORG] } }];
    const good = replies[key]!;
    replies[key] = [failure];
    render(<OrganizationSetupStep onNext={vi.fn()} />);

    expect(await screen.findByTestId('setup-organization-error')).toBeInTheDocument();
    expect(save()).toBeNull();
    expect(screen.queryByLabelText(/organization name/i)).toBeNull();

    replies[key] = good;
    fireEvent.click(screen.getByTestId('setup-organization-error-retry'));
    expect(await screen.findByRole('button', { name: /save & continue/i })).toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('keeps the form when only the partner cannot be read', async () => {
    replies['GET /partner/me'] = [{ throws: true }];
    render(<OrganizationSetupStep onNext={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /save & continue/i })).toBeInTheDocument();
    expect(screen.getByText(/could not load partner info/i)).toBeInTheDocument();
  });

  it('creates once: a second Save after a refused site uses the first organization', async () => {
    replies['POST /orgs/sites'] = [{ status: 400, body: { error: 'Site name taken' } }, { status: 201, body: SITE }];
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    await submit();
    expect(await screen.findByText('Site name taken')).toBeInTheDocument();
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalledWith('org-1', 'site-1', expect.any(String), expect.any(String)), { timeout: 2000 });
    expect(writes().filter((w) => w === 'POST /orgs/organizations')).toHaveLength(1);
  });

  it('two presses of Save in a row create one organization and one site', async () => {
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    const form = (await screen.findByRole('button', { name: /save & continue/i })).closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
    expect(writes()).toEqual(['POST /orgs/organizations', 'POST /orgs/sites']);
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the request got no answer', { throws: true }],
    ['the answer could not be read', { status: 201, unreadable: true }],
    ['a gateway answered 502', { status: 502, unreadable: true }],
  ] as [string, Reply][])('when %s after creating, it reads again before another Save', async (_name, failure) => {
    replies['POST /orgs/organizations'] = [failure];
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    await screen.findByRole('button', { name: /save & continue/i });
    fireEvent.change(screen.getByLabelText(/organization name/i), { target: { value: 'Contoso' } });
    await submit();

    expect(await screen.findByTestId('setup-organization-error')).toBeInTheDocument();
    expect(save()).toBeNull();

    // The server did create it.
    replies['GET /orgs/organizations'] = [{ body: { data: [ORG] } }];
    fireEvent.click(screen.getByTestId('setup-organization-error-retry'));
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
    expect(writes().filter((w) => w === 'POST /orgs/organizations')).toHaveLength(1);
  });

  it('goes on without "saved" when nothing was changed', async () => {
    replies['GET /orgs/organizations'] = [{ body: { data: [ORG] } }];
    replies['GET /orgs/sites'] = [{ body: { data: [SITE] } }];
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalledWith('org-1', 'site-1', 'Contoso', 'Main Office'));
    expect(screen.queryByText('Organization details saved')).toBeNull();
    expect(writes()).toEqual([]);
  });
});

/**
 * #14905: a self-hosted server starts with a company called "Default Partner".
 * No step asked for its name, so every quote, invoice and invitation carried it.
 */
describe('OrganizationSetupStep: your company', () => {
  const PLACEHOLDER = { id: 'p-1', name: 'Default Partner', slug: 'default-partner' };
  const COMPANY = /your company/i;
  const sent = (path: string) => authMocks.fetchWithAuth.mock.calls
    .filter(([url, init]) => url === path && init?.method === 'PATCH')
    .map(([, init]) => JSON.parse(init.body as string));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    replies = {
      'GET /partner/me': [{ body: PLACEHOLDER }],
      'GET /orgs/organizations': [{ body: { data: [ORG] } }],
      'GET /orgs/sites': [{ body: { data: [SITE] } }],
      'PATCH /orgs/partners/me': [{ body: {} }],
      'PATCH /orgs/organizations/org-1': [{ body: ORG }],
      'PATCH /orgs/sites/site-1': [{ body: SITE }],
      'POST /orgs/organizations': [{ status: 201, body: ORG }],
      'POST /orgs/sites': [{ status: 201, body: SITE }],
    };
    authMocks.fetchWithAuth.mockImplementation(respond);
  });

  it('asks for the name instead of offering the placeholder, and writes it to the company', async () => {
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    const field = await screen.findByLabelText(COMPANY);
    expect(field).toHaveValue('');
    expect(screen.queryByText(/default partner/i)).toBeNull();

    fireEvent.change(field, { target: { value: '  Example MSP ' } });
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
    expect(sent('/orgs/partners/me')).toEqual([{ name: 'Example MSP' }]);
  });

  it('does not put the placeholder into the organization either', async () => {
    replies['GET /orgs/organizations'] = [{ body: { data: [] } }];
    render(<OrganizationSetupStep onNext={vi.fn()} />);
    expect(await screen.findByLabelText(/organization name/i)).toHaveValue('');
  });

  it('does not go on with the placeholder: an empty name is asked for, nothing is written, and the field has the focus', async () => {
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    await submit();
    const field = screen.getByLabelText(COMPANY);
    expect(await screen.findByRole('alert')).toHaveTextContent(/name of your company/i);
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(/name of your company/i);
    expect(writes()).toEqual([]);

    fireEvent.change(field, { target: { value: 'Example MSP' } });
    expect(field).not.toHaveAttribute('aria-invalid', 'true');
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
  });

  it('offers a real name that is stored, and writes nothing when it stays', async () => {
    replies['GET /partner/me'] = [{ body: { ...PLACEHOLDER, name: 'Example MSP' } }];
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    expect(await screen.findByLabelText(COMPANY)).toHaveValue('Example MSP');
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalled());
    expect(writes()).toEqual([]);
  });

  it('an internal team can enter the same name twice', async () => {
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    expect(await screen.findByText(/internal it team/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(COMPANY), { target: { value: 'Example Corp' } });
    fireEvent.change(screen.getByLabelText(/organization name/i), { target: { value: 'Example Corp' } });
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalledWith('org-1', 'site-1', 'Example Corp', 'Main Office'), { timeout: 2000 });
    expect(sent('/orgs/partners/me')).toEqual([{ name: 'Example Corp' }]);
    expect(sent('/orgs/organizations/org-1')).toEqual([{ name: 'Example Corp' }]);
  });

  it('after a refused organization, the next Save does not write the saved company again', async () => {
    replies['PATCH /orgs/organizations/org-1'] = [{ status: 400, body: { error: 'Name taken' } }, { body: ORG }];
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    fireEvent.change(await screen.findByLabelText(COMPANY), { target: { value: 'Example MSP' } });
    fireEvent.change(screen.getByLabelText(/organization name/i), { target: { value: 'Fabrikam' } });
    await submit();
    expect(await screen.findByText('Name taken')).toBeInTheDocument();
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
    expect(sent('/orgs/partners/me')).toHaveLength(1);
  });

  it.each([
    ['refused', { status: 400, body: { error: 'This name is reserved' } }, 'This name is reserved'],
    ['not answered', { throws: true }, /unexpected error/i],
  ] as [string, Reply, string | RegExp][])('stays and keeps what was typed when the company is %s', async (_name, failure, message) => {
    replies['PATCH /orgs/partners/me'] = [failure, { body: {} }];
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    fireEvent.change(await screen.findByLabelText(COMPANY), { target: { value: 'Example MSP' } });
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByLabelText(COMPANY)).toHaveValue('Example MSP');
    expect(onNext).not.toHaveBeenCalled();
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
  });

  it('a person who may not change the company is told so, and can go on without it', async () => {
    replies['PATCH /orgs/partners/me'] = [{ status: 403, body: { error: 'Full partner access required' } }];
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    fireEvent.change(await screen.findByLabelText(COMPANY), { target: { value: 'Example MSP' } });
    fireEvent.change(screen.getByLabelText(/site name/i), { target: { value: 'HQ' } });
    await submit();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Full partner access required');
    expect(alert).toHaveTextContent(/go on without/i);
    expect(onNext).not.toHaveBeenCalled();

    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalledWith('org-1', 'site-1', 'Contoso', 'HQ'), { timeout: 2000 });
    expect(sent('/orgs/partners/me')).toHaveLength(1);
  });

  it('after a denied company, a later error of another part does not speak of the company', async () => {
    replies['PATCH /orgs/partners/me'] = [{ status: 403, body: { error: 'MFA required', code: 'MFA_REQUIRED' } }];
    replies['PATCH /orgs/sites/site-1'] = [{ status: 400, body: { error: 'Site name taken' } }];
    render(<OrganizationSetupStep onNext={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText(COMPANY), { target: { value: 'Example MSP' } });
    fireEvent.change(screen.getByLabelText(/site name/i), { target: { value: 'HQ' } });
    await submit();
    expect(await screen.findByText('MFA required')).toBeInTheDocument();
    await submit();
    expect(await screen.findByText('Site name taken')).toBeInTheDocument();
    expect(screen.queryByText(/go on without/i)).toBeNull();
  });

  it('a denied company can be tried again with another name', async () => {
    replies['PATCH /orgs/partners/me'] = [{ status: 403, body: { error: 'Denied' } }, { body: {} }];
    const onNext = vi.fn();
    render(<OrganizationSetupStep onNext={onNext} />);
    fireEvent.change(await screen.findByLabelText(COMPANY), { target: { value: 'Example MSP' } });
    await submit();
    await screen.findByText('Denied');
    fireEvent.change(screen.getByLabelText(COMPANY), { target: { value: 'Example IT' } });
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
    expect(sent('/orgs/partners/me')).toEqual([{ name: 'Example MSP' }, { name: 'Example IT' }]);
  });

  it('when the company could not be read, an empty field is no reason to stop and a typed name is written', async () => {
    replies['GET /partner/me'] = [{ status: 500 }];
    const onNext = vi.fn();
    const first = render(<OrganizationSetupStep onNext={onNext} />);
    expect(await screen.findByLabelText(COMPANY)).toHaveValue('');
    await submit();
    await waitFor(() => expect(onNext).toHaveBeenCalled());
    expect(writes()).toEqual([]);
    first.unmount();

    render(<OrganizationSetupStep onNext={onNext} />);
    fireEvent.change(await screen.findByLabelText(COMPANY), { target: { value: 'Example MSP' } });
    await submit();
    await waitFor(() => expect(sent('/orgs/partners/me')).toEqual([{ name: 'Example MSP' }]));
  });

  it('a Retry of the lists does not replace the company that was typed', async () => {
    replies['GET /orgs/organizations'] = [{ body: { data: [] } }];
    replies['POST /orgs/organizations'] = [{ throws: true }];
    replies['PATCH /orgs/partners/me'] = [{ status: 400, body: { error: 'This name is reserved' } }, { body: {} }];
    render(<OrganizationSetupStep onNext={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText(COMPANY), { target: { value: 'Breeze' } });
    await submit();
    await screen.findByText('This name is reserved');
    fireEvent.change(screen.getByLabelText(COMPANY), { target: { value: 'Example MSP' } });
    await submit();
    fireEvent.click(await screen.findByTestId('setup-organization-error-retry'));
    expect(await screen.findByLabelText(COMPANY)).toHaveValue('Example MSP');
  });
});

/** A server that keeps what was written, behind the real scoping rule, with `selected` as the organization of the header. */
function serveRecords(selected: string | null) {
  const db = {
    orgs: [{ id: 'org-a', name: 'Alpha' }, { id: 'org-b', name: 'Beta' }],
    sites: [{ id: 'site-b', name: 'Beta HQ', orgId: 'org-b' }] as Array<{ id: string; name: string; orgId: string }>,
    /** Set to lose the answer to the next site create: `true` after it was written, `'dropped'` before. */
    loseSiteAnswer: false as boolean | 'dropped',
  };
  const urls: string[] = [];
  const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
  authMocks.fetchWithAuth.mockImplementation(async (raw: string, options: FetchWithAuthOptions = {}) => {
    const { method = 'GET', body, ...scope } = options;
    const url = applyOrgId(raw, { ...scope, ambient: selected });
    urls.push(`${method} ${url}`);
    const [path, query] = url.split('?');
    const params = new URLSearchParams(query);
    const sent = typeof body === 'string' ? JSON.parse(body) : null;
    if (path === '/users/me') return answer({ requiresSetup: true });
    if (path === '/partner/me') return answer({ id: 'p-1', name: 'My MSP', slug: 'my-msp' });
    if (path === '/orgs/organizations') return answer({ data: db.orgs.map((org) => ({ ...org })) });
    if (path === '/orgs/sites' && method === 'GET') {
      const orgId = params.get('organizationId') ?? params.get('orgId');
      if (orgId && !db.orgs.some((org) => org.id === orgId)) return answer({ error: 'Access to this organization denied' }, 403);
      return answer({ data: db.sites.filter((site) => !orgId || site.orgId === orgId) });
    }
    if (path === '/orgs/sites') {
      const lost = db.loseSiteAnswer;
      db.loseSiteAnswer = false;
      const site = { id: `site-${db.sites.length + 1}`, name: sent.name, orgId: sent.orgId };
      if (lost !== 'dropped') db.sites.push(site);
      if (lost) throw new TypeError('Failed to fetch');
      return answer(site, 201);
    }
    const [, , kind, id] = path!.split('/');
    const record = (kind === 'sites' ? db.sites : db.orgs).find((candidate) => candidate.id === id);
    if (method === 'PATCH' && record) return answer(Object.assign(record, sent));
    return answer({}, 200);
  });
  return { db, urls, siteReads: () => urls.filter((url) => url.startsWith('GET /orgs/sites')) };
}

const namesOf = (records: Array<{ id: string; name: string }>) => Object.fromEntries(records.map(({ id, name }) => [id, name]));
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('OrganizationSetupStep: which organization it reads and writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    ['nothing', null],
    ['another organization', 'org-b'],
    ['an organization that is out of reach', 'org-gone'],
  ])('reads the sites of the organization it edits, with %s selected in the header', async (_name, selected) => {
    const server = serveRecords(selected);
    server.db.sites.push({ id: 'site-a', name: 'Alpha HQ', orgId: 'org-a' });
    render(<OrganizationSetupStep onNext={vi.fn()} />);

    expect(await screen.findByLabelText(/site name/i)).toHaveValue('Alpha HQ');
    expect(server.siteReads()).not.toEqual([]);
    for (const url of server.siteReads()) {
      const params = new URLSearchParams(url.split('?')[1]);
      expect(params.get('organizationId')).toBe('org-a');
      expect(params.get('orgId')).toBeNull();
    }
    expect(server.urls.filter((url) => url.includes('orgId='))).toEqual([]);

    type(/site name/i, 'Alpha Main');
    await submit();
    await waitFor(() => expect(namesOf(server.db.sites)).toEqual({ 'site-a': 'Alpha Main', 'site-b': 'Beta HQ' }));
  });

  it.each([['reached the server', true], ['never reached it', 'dropped']] as const)(
    'after a rename and a site create without an answer that %s, Retry and Save go on with the same organization',
    async (_name, lose) => {
      const server = serveRecords('org-b');
      server.db.loseSiteAnswer = lose;
      const onNext = vi.fn();
      render(<OrganizationSetupStep onNext={onNext} />);
      await screen.findByLabelText(/site name/i);
      // Renamed, it is the last of the list by name.
      type(/organization name/i, 'Zeta');
      type(/site name/i, 'Main');
      await submit();
      fireEvent.click(await screen.findByTestId('setup-organization-error-retry'));
      expect(await screen.findByLabelText(/organization name/i)).toHaveValue('Zeta');
      await submit();
      await waitFor(() => expect(onNext).toHaveBeenCalledWith('org-a', expect.any(String), 'Zeta', 'Main'), { timeout: 2000 });
      expect(namesOf(server.db.orgs)).toEqual({ 'org-a': 'Zeta', 'org-b': 'Beta' });
      expect(server.db.sites.map(({ orgId, name }) => `${orgId} ${name}`)).toEqual(['org-b Beta HQ', 'org-a Main']);
    },
  );

  it('Back from a later step returns to the organization and the site that were saved', async () => {
    localStorage.clear();
    localStorage.setItem('breeze-setup-step', '1');
    useAuthStore.setState({ isAuthenticated: true, isLoading: false });
    const server = serveRecords('org-b');
    render(<SetupWizard />);
    await screen.findByLabelText(/organization name/i);
    type(/organization name/i, 'Zeta');
    type(/site name/i, 'Main');
    await submit();
    fireEvent.click(await screen.findByRole('button', { name: /back/i }, { timeout: 2000 }));
    // By name, this one now comes before the site that was saved.
    server.db.sites.push({ id: 'site-c', name: 'Annex', orgId: 'org-a' });

    expect(await screen.findByLabelText(/organization name/i)).toHaveValue('Zeta');
    expect(screen.getByLabelText(/site name/i)).toHaveValue('Main');
    type(/organization name/i, 'Zeta Two');
    type(/site name/i, 'Main Two');
    await submit();
    await waitFor(() => expect(namesOf(server.db.sites)).toEqual({ 'site-b': 'Beta HQ', 'site-2': 'Main Two', 'site-c': 'Annex' }));
    expect(namesOf(server.db.orgs)).toEqual({ 'org-a': 'Zeta Two', 'org-b': 'Beta' });
  });

  it.each([
    ['organization', { orgId: 'org-gone', siteId: 'site-gone' }],
    ['site', { orgId: 'org-a', siteId: 'site-gone' }],
  ])('says so when the kept %s is gone, saves nothing, and goes on with another only when asked', async (_name, kept) => {
    const server = serveRecords(null);
    render(<OrganizationSetupStep {...kept} onNext={vi.fn()} />);
    expect(await screen.findByTestId('setup-organization-gone')).toHaveTextContent('no longer');
    expect(save()).toBeNull();
    fireEvent.click(screen.getByTestId('setup-organization-gone-retry'));
    expect(await screen.findByTestId('setup-organization-gone')).toBeInTheDocument();
    expect(writes()).toEqual([]);

    fireEvent.click(screen.getByTestId('setup-organization-other'));
    expect(await screen.findByLabelText(/organization name/i)).toHaveValue('Alpha');
    expect(server.db.orgs).toHaveLength(2);
    expect(writes()).toEqual([]);
  });

  it('a name typed for a new organization is not put on another one that appeared meanwhile', async () => {
    const server = serveRecords(null);
    const { orgs } = server.db;
    server.db.orgs = [];
    server.db.sites = [];
    const route = authMocks.fetchWithAuth.getMockImplementation()!;
    authMocks.fetchWithAuth.mockImplementation(async (url: string, init?: FetchWithAuthOptions) => {
      if (url === '/orgs/organizations' && init?.method === 'POST') throw new TypeError('Failed to fetch');
      return route(url, init);
    });
    render(<OrganizationSetupStep onNext={vi.fn()} />);
    await screen.findByLabelText(/organization name/i);
    type(/organization name/i, 'Contoso');
    await submit();
    await screen.findByTestId('setup-organization-error');
    server.db.orgs = orgs;
    fireEvent.click(screen.getByTestId('setup-organization-error-retry'));
    expect(await screen.findByLabelText(/organization name/i)).toHaveValue('Alpha');
  });
});
