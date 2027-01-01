/**
 * What each action of the admin pages sends: address, method, headers and body,
 * to the letter. Written against the pages before their windows changed.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'operator-1' }, tokens: null };
  const useAuthStore = Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state,
    setState: vi.fn(),
    subscribe: () => () => {},
  });
  return { fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args), useAuthStore, registerOrgIdProvider: vi.fn() };
});
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org 1', organizations: [{ id: 'org 1', name: 'Example Customer' }], sites: [] };
  const useOrgStore = Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state,
    subscribe: () => () => {},
  });
  return { useOrgStore };
});
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));

import AccountDeletionRequestDetail from './AccountDeletionRequestDetail';
import AiKillSwitch from './AiKillSwitch';
import LlmProviderCatalog from './LlmProviderCatalog';
import OrgConnectedAppsPage from './OrgConnectedAppsPage';
import ThirdPartyCatalog from './ThirdPartyCatalog';
import TrustQueue from './TrustQueue';
import UserDevicesPage from './UserDevicesPage';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

const answer = (body: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
/** As the browser answers it: reading the body of a 204 throws. */
const noContent = (): Response =>
  ({ ok: true, status: 204, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } }) as unknown as Response;

/** `reads` by address; every write gets `written`. */
function server(reads: Record<string, unknown>, written: () => Response = () => answer({ success: true })) {
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return written();
    const path = Object.keys(reads).sort((a, b) => b.length - a.length).find((key) => url.startsWith(key));
    if (!path) throw new Error(`Unexpected read: ${url}`);
    return answer(reads[path]);
  });
}
const writes = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method);
/** The one write, and nothing else in its options. */
async function sent(url: string, init: { method: string; headers?: Record<string, string>; body?: unknown }) {
  await waitFor(() => expect(writes()).toHaveLength(1));
  const [[sentUrl, sentInit]] = writes() as [[string, RequestInit]];
  expect(sentUrl).toBe(url);
  expect({ ...sentInit, ...('body' in sentInit ? { body: JSON.parse(String(sentInit.body)) } : {}) }).toEqual(init);
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const clickId = (id: string) => fireEvent.click(screen.getByTestId(id));
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
/** Says yes in the page's own question; in a browser window the stub below already did. */
async function sayYes(testId: string) {
  await Promise.resolve();
  const button = screen.queryByTestId(testId);
  if (button) fireEvent.click(button);
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
  window.location.hash = '';
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('account deletion request', () => {
  const request = {
    requestId: 'req/1',
    status: 'pending',
    requestedAt: '2026-12-01T10:00:00Z',
    processBy: '2026-12-31T10:00:00Z',
    processedAt: null,
    processedBy: null,
    reason: 'Leaving',
    adminNote: null,
    orgId: null,
    user: { id: 'user-1', email: 'person@example.com', name: 'Example Person', joinedAt: null },
  };
  const url = '/admin/account-deletion-requests/req%2F1';
  const open = async () => {
    server({ [url]: request }, () => answer({ ...request, status: 'processing' }));
    render(<AccountDeletionRequestDetail requestId="req/1" />);
    await screen.findByText('Leaving');
    expect(fetchWithAuth.mock.calls[0]![0]).toBe(url);
  };

  it('approve without a note sends the action alone', async () => {
    await open();
    click('Approve and queue for processing');
    type(screen.getByLabelText("Type the user's email to confirm"), ' person@example.com ');
    click('Approve');
    await sent(`${url}/process`, { method: 'POST', body: { action: 'approve' } });
  });

  it('approve with a note sends the note trimmed', async () => {
    await open();
    click('Approve and queue for processing');
    type(screen.getByLabelText("Type the user's email to confirm"), 'person@example.com');
    type(screen.getByLabelText(/^Note/), '  checked  ');
    click('Approve');
    await sent(`${url}/process`, { method: 'POST', body: { action: 'approve', adminNote: 'checked' } });
  });

  it('reject sends the note, and nothing before there is one', async () => {
    await open();
    click('Reject');
    type(screen.getByLabelText("Type the user's email to confirm"), 'person@example.com');
    // The button of the window, drawn after the one of the page.
    const reject = () => fireEvent.click(screen.getAllByRole('button', { name: 'Reject' }).at(-1)!);
    reject();
    expect(writes()).toEqual([]);
    type(screen.getByLabelText(/^Note/), ' still needed ');
    reject();
    await sent(`${url}/process`, { method: 'POST', body: { action: 'reject', adminNote: 'still needed' } });
  });

  it('nothing is sent until the email matches', async () => {
    await open();
    click('Approve and queue for processing');
    type(screen.getByLabelText("Type the user's email to confirm"), 'someone@example.com');
    click('Approve');
    expect(writes()).toEqual([]);
  });
});

describe('AI kill switch', () => {
  const row = { killed: false, epoch: 4, reason: null, updatedBy: null, updatedByName: null, updatedByEmail: null, updatedAt: '2026-12-01T10:00:00Z' };

  it.each([[false, true], [true, false]])('from killed %s it asks for killed %s with the trimmed reason', async (killed, next) => {
    server({ '/admin/ai-kill-state': { data: { ...row, killed } } }, () => answer({ data: { killed: next, epoch: 5 } }));
    render(<AiKillSwitch />);
    fireEvent.click(await screen.findByTestId('ai-kill-switch-toggle'));
    type(await screen.findByTestId('ai-kill-switch-confirm-reason'), '  incident 12  ');
    clickId('ai-kill-switch-confirm-submit');
    await sent('/admin/ai-kill-state', { method: 'POST', body: { killed: next, reason: 'incident 12' } });
  });
});

describe('LLM provider catalog', () => {
  const price = { providerModel: 'vendor/model', inputCentsPerM: 1, outputCentsPerM: 2, cacheReadCentsPerM: 3, cacheWriteCentsPerM: 4 };
  const entry = {
    entryId: 'entry-1', slug: 'example', name: 'Example AI', status: 'listed', activeRevisionId: 'rev-1', notes: null, createdAt: '2026-08-01T00:00:00Z',
    revisions: [{ revisionId: 'rev-1', revision: 1, baseUrl: 'https://ai.example.com', authMode: 'x-api-key', modelMap: { 'model-a': price }, dataNote: null, createdAt: '2026-08-01T00:00:00Z', verifiedModels: [], verifications: [] }],
  };
  const open = async (written?: () => Response) => {
    server({ '/admin/llm-provider-catalog': [entry], '/admin/ai-models': { models: [{ modelId: 'model-a', lifecycle: 'available' }] } }, written);
    render(<LlmProviderCatalog />);
    await screen.findByText('Example AI');
  };

  it('delist', async () => {
    await open();
    clickId('llm-catalog-row-entry-1-delist');
    await sayYes('llm-catalog-delist-confirm');
    await sent('/admin/llm-provider-catalog/entry-1/status', { method: 'PATCH', body: { status: 'delisted' } });
  });

  it('a new revision', async () => {
    await open();
    clickId('llm-catalog-row-entry-1-add-revision');
    type(await screen.findByTestId('llm-catalog-revision-baseurl'), ' https://new.example.com ');
    fireEvent.change(screen.getByTestId('llm-catalog-revision-authmode'), { target: { value: 'bearer' } });
    type(screen.getByTestId('llm-catalog-revision-datanote'), ' kept for a day ');
    clickId('llm-catalog-modelmap-model-a-included');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-providermodel'), ' vendor/model ');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-input'), '1');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-output'), '2');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-cacheread'), '3');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-cachewrite'), '4');
    clickId('llm-catalog-revision-submit');
    await sent('/admin/llm-provider-catalog/entry-1/revisions', {
      method: 'POST',
      body: { baseUrl: 'https://new.example.com', authMode: 'bearer', modelMap: { 'model-a': price }, dataNote: 'kept for a day' },
    });
  });

  it('a verification with the key typed for it', async () => {
    await open(() => answer({ passed: true, steps: [] }));
    clickId('llm-catalog-row-entry-1-toggle');
    fireEvent.click(await screen.findByTestId('llm-catalog-revision-rev-1-model-a-verify'));
    type(await screen.findByTestId('llm-catalog-verify-apikey'), ' typed-key ');
    clickId('llm-catalog-verify-submit');
    await sent('/admin/llm-provider-catalog/revisions/rev-1/verify', { method: 'POST', body: { modelId: 'model-a', apiKey: 'typed-key' } });
  });
});

describe('connected apps of an organization', () => {
  const app = { clientId: 'client/1', displayName: 'Example App', activeUserCount: 2, totalUserCount: 3, clientCreatedAt: '2026-08-01T00:00:00Z', lastUsedAt: null, block: null };
  const url = '/admin/orgs/org%201/oauth-clients';
  const open = async (client: unknown) => {
    server({ [url]: { clients: [client] } }, noContent);
    render(<OrgConnectedAppsPage />);
    await screen.findByText('Example App');
    expect(fetchWithAuth.mock.calls[0]).toEqual([url]);
  };

  it('block sends the trimmed reason', async () => {
    await open(app);
    click('Block org-wide');
    type(screen.getByLabelText(/^Reason/), '  vendor review  ');
    // The button of the window, drawn after the one of the row.
    fireEvent.click(screen.getAllByRole('button', { name: 'Block org-wide' }).at(-1)!);
    await sent(`${url}/client%2F1/block-globally`, { method: 'POST', body: { reason: 'vendor review' } });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });

  it('unblock sends no body', async () => {
    await open({ ...app, block: { blockedAt: '2026-12-01T10:00:00Z', blockedUntil: null, blockedReason: null } });
    click('Unblock');
    fireEvent.click(screen.getAllByRole('button', { name: 'Unblock' }).at(-1)!);
    await sent(`${url}/client%2F1/unblock-globally`, { method: 'POST' });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });
});

describe('devices of a user', () => {
  it('block sends the trimmed reason', async () => {
    const device = { id: 'device/1', deviceId: 'install-1', platform: 'ios', model: 'Example Phone', osVersion: null, appVersion: null, lastActiveAt: null, status: 'active', blockedAt: null, blockedReason: null, createdAt: '2026-08-01T00:00:00Z' };
    server({ '/admin/users/user%2F1/mobile-devices': { devices: [device] }, '/users/user%2F1': { id: 'user/1', name: 'Example Person', email: 'person@example.com' } }, noContent);
    render(<UserDevicesPage userId="user/1" />);
    await screen.findByText('Example Phone');
    expect(fetchWithAuth.mock.calls).toEqual([['/admin/users/user%2F1/mobile-devices'], ['/users/user%2F1']]);
    click('Block this device');
    type(screen.getByLabelText(/^Reason/), '  lost phone  ');
    click('Block device');
    await sent('/admin/users/user%2F1/mobile-devices/device%2F1/block', { method: 'POST', body: { reason: 'lost phone' } });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });
});

describe('third-party catalog', () => {
  const entry = {
    id: 'app-1', source: 'third_party', packageId: 'Example.App', vendor: 'Example', friendlyName: 'Example App', category: 'application',
    defaultSeverity: 'low', breezeTested: true, lastTestedAt: null, lastTestedVersion: '1.0', lastTestedResult: null, notes: 'Note', homepageUrl: 'https://example.com',
  };
  const open = async () => {
    server({ '/third-party-catalog': { items: [entry], total: 1 } });
    render(<ThirdPartyCatalog />);
    await screen.findByText('Example App');
  };

  it('reads the list, a search and the tested entries', async () => {
    await open();
    expect(fetchWithAuth.mock.calls).toEqual([['/third-party-catalog?limit=500']]);
    type(screen.getByTestId('catalog-search'), ' fire fox ');
    await waitFor(() => expect(fetchWithAuth.mock.calls.at(-1)).toEqual(['/third-party-catalog?limit=500&search=fire+fox']));
    clickId('catalog-filter-tested');
    await waitFor(() => expect(fetchWithAuth.mock.calls.at(-1)).toEqual(['/third-party-catalog?limit=500&search=fire+fox&breezeTested=true']));
  });

  it('delete', async () => {
    await open();
    clickId('catalog-row-app-1-delete');
    await sayYes('catalog-delete-confirm');
    await sent('/third-party-catalog/app-1', { method: 'DELETE' });
  });

  it('a test of the version that was typed', async () => {
    vi.spyOn(window, 'prompt').mockReturnValue(' 2.0 ');
    await open();
    clickId('catalog-row-app-1-retest');
    await sent('/third-party-catalog/app-1/test', { method: 'POST', headers: JSON_HEADERS, body: { version: '2.0' } });
  });

  it('a new entry, empty texts as null', async () => {
    await open();
    clickId('catalog-add-button');
    type(screen.getByTestId('catalog-editor-packageId'), ' New.App ');
    type(screen.getByTestId('catalog-editor-vendor'), ' New ');
    type(screen.getByTestId('catalog-editor-friendlyName'), ' New App ');
    clickId('catalog-editor-submit');
    await sent('/third-party-catalog', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: { source: 'third_party', packageId: 'New.App', vendor: 'New', friendlyName: 'New App', defaultSeverity: 'unknown', breezeTested: false, notes: null, homepageUrl: null },
    });
  });

  it('a changed entry, whole', async () => {
    await open();
    clickId('catalog-row-app-1-edit');
    type(screen.getByTestId('catalog-editor-severity'), 'critical');
    clickId('catalog-editor-tested');
    clickId('catalog-editor-submit');
    await sent('/third-party-catalog/app-1', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: { source: 'third_party', packageId: 'Example.App', vendor: 'Example', friendlyName: 'Example App', defaultSeverity: 'critical', breezeTested: false, notes: 'Note', homepageUrl: 'https://example.com' },
    });
  });
});

describe('partner trust queue', () => {
  const row = {
    id: 'partner/1', name: 'Example MSP', slug: 'example', plan: 'starter', status: 'active', trustState: 'restricted', trustReason: null,
    trustChangedAt: null, trustReviewRequestedAt: null, createdAt: '2026-08-01T00:00:00Z', signupIp: null, signupIpClass: 'unknown', signupIpAsn: null, deviceCount: 0,
    fraudFlagRestore: { previousTrustState: 'trusted', restrictedAt: '2026-12-01T10:00:00Z', flags: [{ id: 'f1', kind: 'k', stripeObjectId: 'o1', outcome: 'restricted' }, { id: 'f2', kind: 'k', stripeObjectId: 'o2', outcome: 'restricted' }] },
  };
  const open = async (over: Partial<typeof row> = {}) => {
    server({ '/admin/trust/queue': { partners: [{ ...row, ...over }], nextCursor: null } }, () => answer({ success: true, trustState: 'trusted' }));
    render(<TrustQueue />);
    await screen.findByText('Example MSP');
  };
  const prompts = (...answers: Array<string | null>) => {
    const spy = vi.spyOn(window, 'prompt');
    answers.forEach((text) => spy.mockReturnValueOnce(text));
    return spy;
  };

  it('approve of a restricted partner sends the reason as typed, and the override', async () => {
    prompts(' looked at it ');
    await open();
    click('Approve');
    await sayYes('trust-queue-override-confirm');
    await sent('/admin/partners/partner%2F1/trust/promote', { method: 'POST', headers: JSON_HEADERS, body: { reason: ' looked at it ', override: true } });
  });

  it('approve of another partner sends no override', async () => {
    prompts('looked at it');
    await open({ trustState: 'probation' });
    click('Approve');
    await sent('/admin/partners/partner%2F1/trust/promote', { method: 'POST', headers: JSON_HEADERS, body: { reason: 'looked at it' } });
  });

  it('restrict', async () => {
    prompts('needs a look');
    await open();
    click('Restrict');
    await sent('/admin/partners/partner%2F1/trust/restrict', { method: 'POST', headers: JSON_HEADERS, body: { reason: 'needs a look' } });
  });

  it('suspend asks for the reason, then for the email of the admin', async () => {
    const spy = prompts('confirmed by hand', 'admin@example.com');
    await open();
    click('Suspend');
    await sent('/admin/partners/partner%2F1/suspend-for-abuse', { method: 'POST', headers: JSON_HEADERS, body: { reason: 'confirmed by hand', confirmEmail: 'admin@example.com' } });
    expect(spy.mock.calls.map(([question]) => question)).toEqual(['Reason for suspending Example MSP:', 'Confirm your platform-admin account email:']);
  });

  it('restore names every flag of the restriction', async () => {
    await open();
    click('Restore');
    await sayYes('trust-queue-restore-confirm');
    await sent('/admin/partners/partner%2F1/trust/fraud-flag-restore', { method: 'POST', headers: JSON_HEADERS, body: { flagIds: ['f1', 'f2'] } });
  });
});
