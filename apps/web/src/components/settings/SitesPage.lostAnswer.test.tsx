import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SitesPage from './SitesPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: { user: null }) => unknown) => sel({ user: null }),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
const ORG = '11111111-1111-4111-8111-111111111111';
vi.mock('../../stores/orgStore', async () => {
  const { create } = await import('zustand');
  return { useOrgStore: create(() => ({ currentOrgId: '11111111-1111-4111-8111-111111111111', organizations: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Org A' }] })) };
});
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }) }));

const fetchMock = vi.mocked(fetchWithAuth);
const toast = vi.mocked(showToast);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const site = (id: string, name: string, createdAt: string) => ({ id, orgId: ORG, name, timezone: 'UTC', deviceCount: 0, createdAt });
// The same name as the new one, from long ago: it does not prove that the new one was saved.
const OLD = site('old', 'Branch', '2026-01-01T00:00:00Z');

let list: object[];
let listFails: boolean;
let create: () => Promise<Response>;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').length;
const save = () => fireEvent.click(screen.getByTestId('site-form-submit'));

async function send() {
  window.location.hash = '';
  render(<SitesPage />);
  await screen.findAllByText('Branch');
  fireEvent.click(screen.getByRole('button', { name: /add site/i }));
  fireEvent.change(await screen.findByTestId('site-form-name'), { target: { value: 'Branch' } });
  save();
  await waitFor(() => expect(posts()).toBe(1));
}

describe('SitesPage: a new site without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    list = [OLD];
    listFails = false;
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/orgs/sites' && init?.method === 'POST') return create();
      if (String(url).startsWith('/orgs/sites')) return listFails ? json({}, 503) : json({ data: list, pagination: { total: list.length } });
      return json({});
    });
  });

  it('lost after the server: says that it was saved, and closes as after a success', async () => {
    create = async () => { list = [OLD, site('new', 'Branch', new Date().toISOString())]; throw new TypeError('Failed to fetch'); };
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: expect.stringMatching(/"Branch" is in the list: it was saved/) }));
    expect(toast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId('site-form-submit')).toBeNull());
    expect(posts()).toBe(1);
  });

  it('lost before the server: an older site of that name proves nothing, and the person decides', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    expect(await screen.findByText(/the new entry is not in the list/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByTestId('site-form-name')).toHaveValue('Branch');
    create = async () => json(site('new', 'Branch', new Date().toISOString()), 201);
    save();
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: expect.stringContaining('Branch') }));
    expect(screen.queryByTestId('site-form-lost')).toBeNull();
  });

  it('a row that came after the look is found by the next press, which makes no second one', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    list = [OLD, site('new', 'Branch', new Date().toISOString())];
    save();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(posts()).toBe(1);
  });

  it('found after the form was changed: the form stays with the change, and the next press changes that site', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    list = [OLD, site('new', 'Branch', new Date().toISOString())];
    fireEvent.change(screen.getByTestId('site-form-name'), { target: { value: 'Branch North' } });
    save();
    expect(await screen.findByText(/"Branch" was saved as you sent it before/)).toBeInTheDocument();
    expect(screen.getByText(/Saving now changes that entry/)).toBeInTheDocument();
    expect(screen.getByTestId('site-form-name')).toHaveValue('Branch North');
    expect(toast).not.toHaveBeenCalled();
    save();
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => url === '/orgs/sites/new' && init?.method === 'PATCH' && String(init.body).includes('Branch North')).length).toBe(1));
    await waitFor(() => expect(screen.queryByTestId('site-form-submit')).toBeNull());
    expect(posts()).toBe(1);
  });

  it('deleted by somebody after it was found: says so, keeps the text, and the next Save makes a new one', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    list = [OLD, site('new', 'Branch', new Date().toISOString())];
    fireEvent.change(screen.getByTestId('site-form-name'), { target: { value: 'Branch North' } });
    save();
    await screen.findByText(/"Branch" was saved as you sent it before/);
    list = [OLD];
    const before = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => (init?.method === 'PATCH' ? json({ error: 'Site not found' }, 404) : before(url, init)));
    save();
    await waitFor(() => expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/"Branch" is no longer there. Saving now makes a new one/) }]]));
    expect(screen.queryByText(/Saving now changes that entry/)).toBeNull();
    expect(screen.getByTestId('site-form-name')).toHaveValue('Branch North');
    expect(posts()).toBe(1);
    create = async () => json(site('newer', 'Branch North', new Date().toISOString()), 201);
    save();
    await waitFor(() => expect(screen.queryByTestId('site-form-submit')).toBeNull());
    expect(posts()).toBe(2);
  });

  it('a site of the same name with another address is the one of a colleague, and is never changed', async () => {
    create = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    list = [OLD, { ...site('theirs', 'Branch', new Date().toISOString()), address: { city: 'Utrecht' } }];
    fireEvent.change(screen.getByTestId('site-form-name'), { target: { value: 'Branch North' } });
    save();
    await waitFor(() => expect(posts()).toBe(2));
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('holds the button, with the reason, until the list could be read', async () => {
    create = async () => { list = [OLD, site('new', 'Branch', new Date().toISOString())]; listFails = true; return new Response('<html>', { status: 504 }); };
    await send();
    expect(await screen.findByText(/and the list could not be read/)).toBeInTheDocument();
    expect(screen.getByTestId('site-form-submit')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('site-form-submit')).toHaveAccessibleDescription(/No answer came back/);
    expect(screen.getByTestId('site-form-name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    save();
    await act(async () => {});
    expect(posts()).toBe(1);
    listFails = false;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  });

  it('a form that was closed meanwhile leaves no notice in the next one', async () => {
    create = async () => { listFails = true; throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByTestId('site-form-lost');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: /add site/i }));
    expect(await screen.findByTestId('site-form-name')).toHaveValue('');
    expect(screen.queryByTestId('site-form-lost')).toBeNull();
  });

  it('closed while it is not known: says so once, and reads the list again', async () => {
    create = async () => { listFails = true; throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/and the list could not be read/);
    const reads = () => fetchMock.mock.calls.filter(([url, init]) => String(url).startsWith('/orgs/sites?') && !init?.method).length;
    const before = reads();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/not known whether "Branch" was saved/) }]]));
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it('a refusal stays as it was', async () => {
    create = async () => json({ error: 'Site limit reached' }, 403);
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Site limit reached' })));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('site-form-lost')).toBeNull();
  });

  it('a slow answer is waited for', async () => {
    let answer!: (response: Response) => void;
    create = () => new Promise((resolve) => { answer = resolve; });
    await send();
    save();
    expect(posts()).toBe(1);
    expect(screen.queryByTestId('site-form-lost')).toBeNull();
    await act(async () => answer(json(site('new', 'Branch', new Date().toISOString()), 201)));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  });
});
