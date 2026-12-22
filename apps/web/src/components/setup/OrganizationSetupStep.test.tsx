import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authMocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: authMocks.fetchWithAuth, registerOrgIdProvider: vi.fn() }));

import OrganizationSetupStep from './OrganizationSetupStep';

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

  it('updates the site of the organization it updates', async () => {
    replies['GET /orgs/organizations'] = [{ body: { data: [ORG] } }];
    replies['GET /orgs/sites'] = [{ body: { data: [{ id: 'site-x', name: 'Annex', orgId: 'org-9' }, SITE] } }];
    render(<OrganizationSetupStep onNext={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText(/site name/i), { target: { value: 'HQ' } });
    await submit();
    await waitFor(() => expect(writes()).toEqual(['PATCH /orgs/sites/site-1']));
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
