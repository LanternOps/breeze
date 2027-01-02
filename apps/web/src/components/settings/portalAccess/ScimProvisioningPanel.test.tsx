import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatsIn } from '@/testUtils/formatsIn';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ScimProvisioningPanel } from './ScimProvisioningPanel';
import type { PortalScimStatusView, PortalScimTokenView } from './types';

const fetchWithAuthMock = vi.fn();
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuthMock(...a),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToastMock = vi.fn();
vi.mock('../../shared/Toast', () => ({
  showToast: (...a: unknown[]) => showToastMock(...a),
}));
// Every mutation goes through runAction (no-silent-mutations): spy on it, keep its behaviour.
const runActionSpy = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@/lib/runAction', async (orig) => {
  const actual = await orig<typeof import('@/lib/runAction')>();
  return {
    ...actual,
    runAction: (...a: Parameters<typeof actual.runAction>) => { runActionSpy.calls += 1; return actual.runAction(...a); },
  };
});

const ORG = '11111111-1111-4111-8111-111111111111';
const STATUS = `/orgs/organizations/${ORG}/portal-scim`;
const TID = '22222222-2222-4222-8222-222222222222';
const SECRET = `brzscim_${'a'.repeat(32)}_${'S'.repeat(43)}`;

function json(body: unknown, status = 200) {
  return Promise.resolve(new Response(status === 204 ? null : JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  }));
}

function token(over: Partial<PortalScimTokenView> = {}): PortalScimTokenView {
  return {
    id: '33333333-3333-4333-8333-333333333333', label: 'Entra provisioning', hint: 'SSSS', tenantId: TID,
    createdAt: '2026-11-14T10:00:00.000Z', lastUsedAt: null, revokedAt: null, usable: true, ...over,
  };
}

function view(over: Partial<PortalScimStatusView> = {}): PortalScimStatusView {
  return {
    tenant: { proven: true, tenantId: TID },
    baseUrl: 'https://api.example.com/api/v1/scim/portal/v2',
    tokens: [token()],
    counts: { provisioned: 12, deactivated: 2 },
    ...over,
  };
}

function mockStatus(v: PortalScimStatusView, extra?: (url: string, init?: RequestInit) => Promise<Response> | undefined) {
  fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
    const handled = extra?.(url, init);
    if (handled) return handled;
    if (url === STATUS && (!init?.method || init.method === 'GET')) return json({ data: v });
    return json({ error: 'unexpected' }, 500);
  });
}

beforeEach(() => {
  fetchWithAuthMock.mockReset();
  showToastMock.mockReset();
  runActionSpy.calls = 0;
});

describe('ScimProvisioningPanel', () => {
  it('shows the Tenant URL, the counts and each token without its secret', async () => {
    mockStatus(view());
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    expect(await screen.findByTestId('portal-scim-base-url')).toHaveValue('https://api.example.com/api/v1/scim/portal/v2');
    expect(screen.getByTestId('portal-scim-counts')).toHaveTextContent('12');
    expect(screen.getByTestId('portal-scim-token-row')).toHaveTextContent('Entra provisioning');
    expect(screen.getByTestId('portal-scim-token-row')).toHaveTextContent('SSSS');
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('an unproven tenant shows the prerequisite and no create button', async () => {
    mockStatus(view({ tenant: { proven: false, tenantId: null }, tokens: [] }));
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    expect(await screen.findByTestId('portal-scim-needs-tenant')).toBeInTheDocument();
    expect(screen.queryByTestId('portal-scim-create')).toBeNull();
  });

  it('a token bound to a tenant that is no longer proven is marked not working', async () => {
    mockStatus(view({ tokens: [token({ usable: false })] }));
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    expect(await screen.findByTestId('portal-scim-token-unusable')).toBeInTheDocument();
  });

  it('create: runAction POST with the label, the secret is shown once with copy, then hidden on close', async () => {
    let created = false;
    mockStatus(view({ tokens: [] }), (url, init) => {
      if (url === `${STATUS}/tokens` && init?.method === 'POST') {
        created = true;
        expect(JSON.parse(String(init.body))).toEqual({ label: 'Entra provisioning' });
        return json({ data: { token: SECRET, tokenInfo: token(), baseUrl: view().baseUrl } }, 201);
      }
      return undefined;
    });
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    fireEvent.click(await screen.findByTestId('portal-scim-create'));
    fireEvent.change(screen.getByTestId('portal-scim-label'), { target: { value: 'Entra provisioning' } });
    fireEvent.click(screen.getByTestId('portal-scim-create-submit'));
    expect(await screen.findByTestId('portal-scim-secret')).toHaveValue(SECRET);
    expect(created).toBe(true);
    expect(runActionSpy.calls).toBe(1);
    fireEvent.click(screen.getByTestId('portal-scim-secret-done'));
    await waitFor(() => expect(screen.queryByTestId('portal-scim-secret')).toBeNull());
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('revoke: confirm, then runAction DELETE of that token and a reload', async () => {
    let revoked = false;
    mockStatus(view(), (url, init) => {
      if (url === `${STATUS}/tokens/${token().id}` && init?.method === 'DELETE') {
        revoked = true;
        return json(null, 204);
      }
      return undefined;
    });
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    fireEvent.click(await screen.findByTestId('portal-scim-revoke'));
    fireEvent.click(await screen.findByTestId('portal-scim-revoke-confirm'));
    await waitFor(() => expect(revoked).toBe(true));
    expect(runActionSpy.calls).toBe(1);
  });

  it('read-only users see the status but no create or revoke', async () => {
    mockStatus(view());
    render(<ScimProvisioningPanel orgId={ORG} canEdit={false} />);
    await screen.findByTestId('portal-scim-token-row');
    expect(screen.queryByTestId('portal-scim-create')).toBeNull();
    expect(screen.queryByTestId('portal-scim-revoke')).toBeNull();
  });

  it('the token limit refusal shows its own message', async () => {
    mockStatus(view({ tokens: [token(), token({ id: '44444444-4444-4444-8444-444444444444' })] }), (url, init) => {
      if (url === `${STATUS}/tokens` && init?.method === 'POST') return json({ error: 'limit', code: 'PORTAL_SCIM_TOKEN_LIMIT' }, 409);
      return undefined;
    });
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    fireEvent.click(await screen.findByTestId('portal-scim-create'));
    fireEvent.change(screen.getByTestId('portal-scim-label'), { target: { value: 'x' } });
    fireEvent.click(screen.getByTestId('portal-scim-create-submit'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    expect(JSON.stringify(showToastMock.mock.calls)).toMatch(/two active provisioning tokens|portalScim\.errors\.limit/i);
  });

  it('a load failure shows an error state with a retry that reloads', async () => {
    let calls = 0;
    fetchWithAuthMock.mockImplementation((url: string) => {
      calls += 1;
      if (url === STATUS && calls > 1) return json({ data: view() });
      return json({ error: 'boom' }, 500);
    });
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    expect(await screen.findByTestId('portal-scim-error')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('portal-scim-retry'));
    expect(await screen.findByTestId('portal-scim-token-row')).toBeInTheDocument();
  });

  it('a failed reload after create keeps the one-time secret on screen and the view as it was', async () => {
    let statusCalls = 0;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === `${STATUS}/tokens` && init?.method === 'POST') {
        return json({ data: { token: SECRET, tokenInfo: token(), baseUrl: view().baseUrl } }, 201);
      }
      if (url === STATUS) {
        statusCalls += 1;
        return statusCalls === 1 ? json({ data: view({ tokens: [] }) }) : json({ error: 'boom' }, 500);
      }
      return json({ error: 'unexpected' }, 500);
    });
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    fireEvent.click(await screen.findByTestId('portal-scim-create'));
    fireEvent.change(screen.getByTestId('portal-scim-label'), { target: { value: 'Entra provisioning' } });
    fireEvent.click(screen.getByTestId('portal-scim-create-submit'));
    expect(await screen.findByTestId('portal-scim-secret')).toHaveValue(SECRET);
    await waitFor(() => expect(statusCalls).toBe(2));
    expect(screen.getByTestId('portal-scim-secret')).toHaveValue(SECRET);
    expect(screen.queryByTestId('portal-scim-error')).toBeNull();
    expect(screen.getByTestId('portal-scim-refresh-failed')).toBeInTheDocument();
  });
});

describe('ScimProvisioningPanel: a token is created and the status is still being read', () => {
  it('the form is gone, the secret and the message are there, and the next token can be created', async () => {
    let first = true;
    const held: Array<() => void> = [];
    let posts = 0;
    mockStatus(view({ tokens: [] }), (url, init) => {
      if (url === `${STATUS}/tokens` && init?.method === 'POST') {
        posts += 1;
        return json({ data: { token: SECRET, tokenInfo: token(), baseUrl: view().baseUrl } }, 201);
      }
      if (url !== STATUS) return undefined;
      if (first) { first = false; return json({ data: view({ tokens: [] }) }); }
      return new Promise((resolve) => { held.push(() => void json({ data: view() }).then(resolve)); });
    });
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    for (const round of [1, 2]) {
      fireEvent.click(await screen.findByTestId('portal-scim-create'));
      fireEvent.change(screen.getByTestId('portal-scim-label'), { target: { value: `Token ${round}` } });
      const submit = screen.getByTestId('portal-scim-create-submit');
      expect(submit).toBeEnabled();
      fireEvent.click(submit);
      fireEvent.click(submit);
      expect(await screen.findByTestId('portal-scim-secret')).toHaveValue(SECRET);
      expect(screen.queryByTestId('portal-scim-label')).toBeNull();
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
      expect(posts).toBe(round);
      expect(held).toHaveLength(round);
      expect(screen.getByTestId('portal-scim-create')).toHaveFocus();
      fireEvent.click(screen.getByTestId('portal-scim-secret-done'));
      await waitFor(() => expect(screen.queryByTestId('portal-scim-secret')).toBeNull());
    }
    held[1]!();
    expect(await screen.findByTestId('portal-scim-token-row')).toBeInTheDocument();
  });
});

it('the focus goes to the label when the form opens, and back to the button after Cancel', async () => {
  mockStatus(view());
  render(<ScimProvisioningPanel orgId={ORG} canEdit />);
  const create = await screen.findByTestId('portal-scim-create');
  expect(document.body).toHaveFocus();
  create.focus();
  fireEvent.click(create);
  expect(screen.getByTestId('portal-scim-label')).toHaveFocus();
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  cancel.focus();
  fireEvent.click(cancel);
  expect(screen.getByTestId('portal-scim-create')).toHaveFocus();
});

describe('the focus after a window of the panel', () => {
  const SECOND = token({ id: '44444444-4444-4444-8444-444444444444', label: 'Second' });
  const revokes = () => screen.getAllByTestId('portal-scim-revoke');
  const ask = async (status: number) => {
    let tokens = [token(), SECOND];
    fetchWithAuthMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method !== 'DELETE') return json({ data: view({ tokens }) });
      if (status !== 204) return json({ error: 'x' }, status);
      tokens = [SECOND];
      return json(null, 204);
    });
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    await screen.findAllByTestId('portal-scim-revoke');
    revokes()[0]!.focus();
    fireEvent.click(revokes()[0]!);
  };

  it('a question that is closed, also after a refusal, gives it back to its button', async () => {
    await ask(500);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(revokes()[0]).toHaveFocus();
    fireEvent.click(revokes()[0]!);
    fireEvent.click(screen.getByTestId('portal-scim-revoke-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('portal-scim-revoke-confirm')).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(revokes()[0]).toHaveFocus();
  });

  it('a revoked token took its button along: the heading of the panel has it', async () => {
    await ask(204);
    fireEvent.click(screen.getByTestId('portal-scim-revoke-confirm'));
    await waitFor(() => expect(screen.queryByTestId('portal-scim-revoke-dialog')).toBeNull());
    expect(screen.getByRole('heading', { level: 3 })).toHaveFocus();
  });

  it.each([[true, 'on "Create token"'], [false, 'on the heading when that has gone']])('the secret is put away (still creatable: %s): %s', async (proven) => {
    let created = false;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') { created = true; return json({ data: { token: SECRET } }, 201); }
      return json({ data: view({ tokens: [], tenant: { proven: proven || !created, tenantId: TID } }) });
    });
    render(<ScimProvisioningPanel orgId={ORG} canEdit />);
    fireEvent.click(await screen.findByTestId('portal-scim-create'));
    fireEvent.change(screen.getByTestId('portal-scim-label'), { target: { value: 'x' } });
    fireEvent.click(screen.getByTestId('portal-scim-create-submit'));
    const done = await screen.findByTestId('portal-scim-secret-done');
    if (!proven) await waitFor(() => expect(screen.queryByTestId('portal-scim-create')).toBeNull());
    done.focus();
    fireEvent.click(done);
    expect(screen.queryByTestId('portal-scim-secret')).toBeNull();
    expect(proven ? screen.getByTestId('portal-scim-create') : screen.getByRole('heading', { level: 3 })).toHaveFocus();
  });
});

it('writes when a token was last used in the language of the person', async () => {
  formatsIn('de-DE');
  mockStatus(view({ tokens: [token({ lastUsedAt: '2026-11-15T10:00:00.000Z' })] }));
  render(<ScimProvisioningPanel orgId={ORG} canEdit />);
  expect(await screen.findByTestId('portal-scim-token-row')).toHaveTextContent(/15\.11\.2026, \d/);
});
