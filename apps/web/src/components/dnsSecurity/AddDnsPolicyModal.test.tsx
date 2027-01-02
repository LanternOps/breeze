import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AddDnsPolicyModal from './AddDnsPolicyModal';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const INTEGRATION_ID = '22222222-2222-2222-2222-222222222222';

function makeJsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status < 300 ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

function mockApi(createResponse: Response) {
  fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/dns-security/integrations') {
      return makeJsonResponse({
        data: [{ id: INTEGRATION_ID, name: 'Cloudflare', provider: 'cloudflare' }],
      });
    }
    if (url === '/dns-security/policies' && init?.method === 'POST') {
      return createResponse;
    }
    throw new Error(`unexpected request ${url}`);
  });
}

async function fillAndSubmit() {
  render(<AddDnsPolicyModal onClose={() => {}} onCreated={() => {}} />);
  await waitFor(() => expect(screen.getByLabelText('Integration')).toBeInTheDocument());
  fireEvent.change(screen.getByLabelText('Policy name'), { target: { value: 'Threat blocklist' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create policy' }));
}

describe('AddDnsPolicyModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('posts the selected integration and lets the API derive the owning org (#8329)', async () => {
    mockApi(makeJsonResponse({ id: 'policy-1', name: 'Threat blocklist', syncScheduled: true }, 201));

    await fillAndSubmit();

    await waitFor(() =>
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/dns-security/policies', expect.objectContaining({ method: 'POST' }))
    );
    const postCall = fetchWithAuthMock.mock.calls.find(([url]) => url === '/dns-security/policies')!;
    const sent = JSON.parse(String(postCall[1]!.body));
    expect(sent).toMatchObject({ integrationId: INTEGRATION_ID, name: 'Threat blocklist', type: 'blocklist' });
  });

  it('shows the API error text, not the generic create-failed message, when the create is rejected', async () => {
    const apiMessage = 'orgId does not match the organization that owns this integration';
    mockApi(makeJsonResponse({ error: apiMessage }, 400));

    await fillAndSubmit();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(apiMessage);
    expect(alert).not.toHaveTextContent('Failed to create policy');
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: apiMessage }));
  });

  it('falls back to the generic create-failed message when the API gives no error text', async () => {
    mockApi(makeJsonResponse(null, 500));

    await fillAndSubmit();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Failed to create policy');
  });
});

describe('where a new policy starts', () => {
  const organizations = useOrgStore.getState();
  const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `int-${i}`, orgId: `org-${i}`, name: `Resolver ${i}`, provider: 'cloudflare' }));
  /** The integrations come when they are let go. */
  const open = async (count: number) => {
    const arrives = Promise.withResolvers<void>();
    fetchWithAuthMock.mockImplementation(async () => { await arrives.promise; return makeJsonResponse({ data: rows(count) }); });
    render(<AddDnsPolicyModal onClose={() => {}} onCreated={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Policy name')).toHaveFocus());
    return async () => { arrives.resolve(); return screen.findByRole('combobox', { name: 'Integration' }); };
  };
  beforeEach(() => {
    vi.clearAllMocks();
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [] });
  });
  afterEach(() => useOrgStore.setState(organizations, true));

  it('on Integration while none is chosen there', async () => {
    const field = await (await open(2))();
    expect(field).toHaveValue('');
    await waitFor(() => expect(field).toHaveFocus());
  });

  it('on the name when the only integration is chosen already', async () => {
    const field = await (await open(1))();
    expect(field).toHaveValue('int-0');
    expect(screen.getByLabelText('Policy name')).toHaveFocus();
  });

  it('takes nobody out of the name who types there when the integrations arrive', async () => {
    const arrive = await open(2);
    fireEvent.change(screen.getByLabelText('Policy name'), { target: { value: 'B' } });
    await arrive();
    expect(screen.getByLabelText('Policy name')).toHaveFocus();
  });

  it('takes nobody out of the name who used the keyboard there, though it is empty again', async () => {
    const arrive = await open(2);
    fireEvent.keyDown(screen.getByLabelText('Policy name'), { key: 'B' });
    await arrive();
    expect(screen.getByLabelText('Policy name')).toHaveFocus();
  });

  it('takes nobody out of the name who pressed it to type there', async () => {
    const arrive = await open(2);
    fireEvent.pointerDown(screen.getByLabelText('Policy name'));
    await arrive();
    expect(screen.getByLabelText('Policy name')).toHaveFocus();
  });

  it('takes nobody out of another field', async () => {
    const arrive = await open(2);
    act(() => screen.getByLabelText('Type').focus());
    await arrive();
    expect(screen.getByLabelText('Type')).toHaveFocus();
  });
});
